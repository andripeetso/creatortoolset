import "./provider-settings.css";
import { clearUpdates, testTargets, updatePrograms, useUpdates } from "./provider-updates";
import { groupComputers } from "./computers-group";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { ArrowLeft, ArrowUpRight, Download, Monitor, Plus, RefreshCw, Stethoscope } from "lucide-react";
import {
  addInstanceTo,
  DRIVERS,
  JOBS,
  isDefaultHome,
  type MacReport,
  removeInstanceFrom,
  retainedJobChecks,
  runsOn,
  samePick,
  sameProviderLaunch,
  usesJobKey,
  withJobCheck,
  type Driver,
  type ModelInfo,
  type ProviderCheck,
  type ProviderInstance,
  type ProviderSettings,
  type ProvidersView,
  type Scope,
  type Selection,
} from "@contracts/providers";
import { canUpdateProgram, type CliId, type UpdateId } from "@contracts/local-ai";
import { readCached } from "@/lib/local-cache";
import { hasTeam, useAuth } from "@/lib/auth";
import { aiInstallProgressOnMac, installAiOnMac, type InstallProgress } from "@/lib/thisMac";
import { autoTestDue, checkForJob, checkProvider, deviceOf, effectiveSelection, modelDisplayName, modelInfoOf, modelsOf, refreshProviderModels, saveOwn, saveWorkspace, thisMacDevice, useProviders } from "@/lib/providers";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { fmtAgo, msg } from "./helpers";
import { AddProviderDialog, instanceId } from "./AddProviderDialog";
import { JobAiPicker } from "./JobAiPicker";
import { ProviderDetail } from "./ProviderDetail";
import { ProviderInstanceCard, providerStatus, withInstance, type ProviderStatus } from "./ProviderInstanceCard";
import { isLocalCli, LocalAiRows, localInstall, localInstallProgress, localRemoveProgram, localSignIn, useLocalAi } from "./AiSetup";
import { hasThisMac } from "./ThisMacSection";
import { providerPages } from "./mac-settings";
import { LocalModelRow } from "./LocalModelRow";
import { YourPlan } from "./UsageSection";
import { ownKeySet, useMyKeys } from "./MyKeysSection";
import { InUse } from "./kit-controls";
import { PageAction } from "./page-action";
import { Card, EmptyRow, ErrorRow, LoadingRow, Row, Section, markSave, saveFailed, Status, StatusDot } from "./ui";
import type { SearchRowId } from "./search";

/** The tools the Mac app can start a sign-in for: in Terminal (the Mac's signInCommands), Muse Code's in the browser. */
const SIGN_IN_DRIVERS: string[] = ["claude", "codex", "grok", "musecode", "antigravity"];

/**
 * Settings → Providers. The computers that run AI are tabs on top. Under them is one bordered panel: on the left the
 * configured providers on the chosen computer and Add provider. The selected editor scrolls independently. Narrow
 * windows open a provider as its own page. The default and job overrides apply across the account's computers.
 * A local install with no Mac app paired, the list is the AI apps found on this computer (the same source as Headless
 * access); its admin also gets the Local model row (LocalModelRow), under the list.
 */
/** "2.1.321" from "2.1.321 (Claude Code)", "codex-cli 0.39.0" or "grok 1.0.4 (d846eb93d94d)": the number a person reads. */
export const shortVersion = (v: string | undefined): string | undefined => v?.match(/\d+(?:\.\d+)+/)?.[0] ?? v;

/** The Install button's busy label from the installer's reported phase and download progress. */
export function formatInstallProgress(p: InstallProgress | null | undefined): string {
  if (p?.phase === "extracting") return "Unpacking…";
  if (p?.phase === "checking") return "Verifying…";
  if (p && p.total > 0) {
    if (p.done >= p.total) return "Unpacking…";
    return `Downloading ${Math.floor((p.done / p.total) * 100)}%`;
  }
  return "Installing…";
}

// Reports only inventory built-in tools. Test a custom command when requested.
const usesReportedTool = (inst: ProviderInstance) => !inst.binaryPath && inst.driver !== "acp";

/** The sign-in and plan in a driver report describe its default login only. */
function driverForAccount(report: MacReport | null, inst: ProviderInstance) {
  if (!usesReportedTool(inst)) return undefined;
  const driver = report?.drivers.find((d) => d.driver === inst.driver);
  if (!driver || (!inst.preset && (!inst.home || isDefaultHome(inst.driver, inst.home)))) return driver;
  return { ...driver, signedIn: undefined, plan: undefined };
}

export function ProvidersSection({ sub }: { sub?: string }) {
  const navigate = useNavigate();
  const me = useAuth((s) => s.me);
  const team = useAuth((s) => hasTeam(s.kind));
  const isAdmin = me?.role === "admin";
  const desktop = hasThisMac();
  const providers = useProviders();
  // their own Anthropic key (never the server's): once added, a job can be switched to it in AI by job
  const { data: myKeys } = useMyKeys();
  const ownAnthropicKey = ownKeySet(myKeys, "ANTHROPIC_API_KEY");
  // the change being saved, shown at once: a read that lands meanwhile never puts the old set back
  const [pending, setPending] = useState<ProvidersView | null>(null);
  const saves = useRef(0);
  const view = pending ?? providers.data;
  const setView = providers.set;
  // the computer's own AI apps; on a hosted server the answer is { local: false } and nothing is shown for it
  const local = useLocalAi();
  const localAi = local.data ?? (local.error ? { local: false, rows: [] } : null);
  // the saved copy paints the page; an AI is tested by itself only once this window has read the server
  const [read, setRead] = useState(false);
  const [tab, setTab] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ computer: string } | null>(null);
  const [params, setParams] = useSearchParams();
  // `?add=1` opens Add provider once, where the page has that button (a computer, and a set this account edits), then the parameter goes
  useEffect(() => {
    if (params.get("add") !== "1" || !view || !me) return;
    const first = view.devices.find((d) => d.id === thisMacDevice()) ?? view.devices.find((d) => d.online) ?? view.devices[0];
    if (first && (isAdmin || view.own)) setAdding({ computer: first.id });
    setParams((p) => (p.delete("add"), p), { replace: true });
  }, [params, setParams, view, me, isAdmin]);
  const [readingStatus, setReadingStatus] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  const [batch, setBatch] = useState<{ running?: "test"; text: string; issues?: string[] } | null>(null);
  const updatesState = useUpdates((s) => s.batch);
  const batching = !!batch?.running || !!updatesState?.running;
  const targets = useRef<{ scope: Scope; view: ProvidersView; tests: ProviderInstance[]; updates: UpdateId[]; hasKey: boolean } | null>(null);
  useEffect(() => () => { targets.current = null; }, []);
  useEffect(() => setBatch(null), [me?.username]);
  const saveQueue = useRef(Promise.resolve());
  const [refreshingModels, setRefreshingModels] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState<{ inst: ProviderInstance; scope: Scope; returned?: boolean } | null>(null);
  /** short click cooldown for Sign in (clears on window focus or after 4 s) so closing OAuth/Terminal never locks retry for 3 min */
  const [signInBusy, setSignInBusy] = useState<string | null>(null);
  /** each install that runs, keyed by driver so row, detail, and Add provider share one busy state */
  const [installs, setInstalls] = useState<Record<string, InstallProgress | null>>({});
  const installingRef = useRef<Map<string, Promise<true | string>>>(new Map());
  // the Mac app installs an AI on this Mac for a window on any server (a Mac app from before it could, or a browser: no)
  const [macInstall, setMacInstall] = useState(false);
  const [macUpdate, setMacUpdate] = useState(false);
  // an install can take an hour: what it switches on or adds afterwards goes through the page's latest set, not the one it started with
  const patchLatest = useRef<(inst: ProviderInstance, p: Partial<ProviderInstance>) => void>(() => {});
  const addLatest = useRef<(deviceId: string, inst: ProviderInstance) => Promise<ProviderInstance>>(async (_, inst) => inst);
  const editingRef = useRef<ProviderSettings | null>(null);
  // the report each AI was last tested for (the page tests an AI once per report)
  const tried = useRef(new Map<string, number>());

  const refreshProviders = providers.refresh;
  const refreshProvidersRef = useRef(refreshProviders);
  refreshProvidersRef.current = refreshProviders;
  const refreshLocal = local.refresh;
  const refreshAll = useCallback(() => {
    void refreshProviders().catch(() => {});
    void refreshLocal().catch(() => {});
  }, [refreshProviders, refreshLocal]);
  useEffect(() => {
    void refreshProviders().then(() => setRead(true), () => {});
  }, [refreshProviders]);
  useEffect(() => {
    let cancelled = false;
    let resumePoll = 0;
    let resumed: string | null = null;
    let finishResumed: (() => void) | null = null;
    const clearResumed = (dropUi: boolean) => {
      if (!resumed) return;
      const active = resumed;
      resumed = null;
      installingRef.current.delete(active);
      finishResumed?.();
      finishResumed = null;
      if (dropUi) setInstalls(({ [active]: _, ...rest }) => rest);
    };
    void aiInstallProgressOnMac().then((p) => {
      if (cancelled) return;
      setMacInstall(!!p);
      setMacUpdate(!!p?.canUpdate);
      const active = p?.active;
      if (!active || installingRef.current.has(active) || useUpdates.getState().batch?.running) return;
      // An install started before this tab mounted: show live progress and keep the button disabled until it finishes.
      resumed = active;
      let finish!: (v: true | string) => void;
      installingRef.current.set(active, new Promise<true | string>((r) => (finish = r)));
      finishResumed = () => finish(true);
      setInstalls((s) => ({ ...s, [active]: p }));
      resumePoll = window.setInterval(() => {
        void aiInstallProgressOnMac().then((next) => {
          if (cancelled) return;
          if (next?.active === active) {
            setInstalls((s) => (active in s ? { ...s, [active]: next } : s));
          } else {
            window.clearInterval(resumePoll);
            resumePoll = 0;
            void refreshProvidersRef.current()
              .catch(() => {})
              .finally(() => clearResumed(!cancelled));
          }
        }, () => {});
      }, 500);
    });
    return () => {
      cancelled = true;
      if (resumePoll) window.clearInterval(resumePoll);
      clearResumed(true);
    };
  }, []);

  // A computer coming online and a tool installed or signed in on it reach this page by themselves: its owner's windows
  // (the admins', for the team's own computer) are told "devices" and the saved copy is read again. What nothing tells:
  // a tool set up in Terminal on a computer that reports later, so coming back to the window reads again while the page
  // waits for one.
  const waiting = !!view && !view.devices.some((d) => d.online && d.report?.drivers.some((x) => x.installed));
  useEffect(() => {
    if (!waiting && !signingIn) return;
    const focus = () => {
      refreshAll();
      setSigningIn((current) => current && { ...current, returned: true });
    };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [waiting, signingIn, refreshAll]);
  useEffect(() => {
    if (!signingIn) return;
    const t = window.setTimeout(() => setSigningIn(null), 180_000);
    return () => window.clearTimeout(t);
  }, [signingIn]);
  useEffect(() => {
    if (!signInBusy) return;
    const clear = () => setSignInBusy(null);
    const t = window.setTimeout(clear, 4_000);
    window.addEventListener("focus", clear);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("focus", clear);
    };
  }, [signInBusy]);

  // One test at a time, by itself: an AI with nothing on record (or failed since the computer last reported) on an online
  // computer that has the tool. Each AI is tried once per report; a failure waits five minutes before it is tried again.
  const testOne = useCallback(async (scopeKey: string, id: string, bulk = false) => {
    const key = `${scopeKey}:${id}`;
    setChecking(key);
    try {
      const before = editingRef.current;
      const original = before?.instances.find((i) => i.id === id);
      if (!original) return;
      const result: ProviderCheck = await checkProvider(scopeKey as Scope, id);
      const current = editingRef.current?.instances.find((i) => i.id === id);
      if (!current || !sameProviderLaunch(original, current)) return;
      if (bulk && (targets.current?.scope !== scopeKey || !targets.current.tests.some((i) => i.id === id))) return;
      const matches = (v: ProvidersView) => {
        const models = modelsOf(v, current);
        const tested = effectiveSelection(before, original, models);
        const selected = effectiveSelection(editingRef.current, current, models);
        return (result.model ?? tested.model) === selected.model && tested.effort === selected.effort && tested.mode === selected.mode;
      };
      if (bulk && targets.current && !matches(targets.current.view)) return;
      setView((v) => v && matches(v) ? { ...v, checks: { ...v.checks, [key]: result } } : v);
      if (!result.ok) return result.error || "Test failed. Open the provider for details.";
      return result.note ? { note: result.note } : true;
    } catch (e) {
      if (!bulk) saveFailed(msg(e));
      return msg(e);
    } finally {
      setChecking(null);
    }
  }, [setView]);
  useEffect(() => {
    if (!read || !view || !me || checking || pending || batching) return;
    const { toOwn, editing: set } = providerPages(view, isAdmin);
    const scopeKey = toOwn ? me.username : "workspace";
    // The driver report describes the default account only. After returning from sign-in,
    // retry the exact login once, even if its previous sign-in failure is still recent.
    if (signingIn?.returned) {
      const { inst, scope } = signingIn;
      const current = set?.instances.find((i) => i.id === inst.id);
      const device = view.devices.find((d) => d.id === inst.device);
      setSigningIn(null);
      if (scope === scopeKey && current?.enabled && sameProviderLaunch(inst, current) && device?.online) {
        if (device.report) tried.current.set(`${scope}:${inst.id}`, device.report.at);
        void testOne(scope, inst.id);
        return;
      }
    }
    for (const i of set?.instances ?? []) {
      if (signingIn?.scope === scopeKey && signingIn.inst.id === i.id) continue;
      const device = view.devices.find((d) => d.id === deviceOf(i));
      const report = device?.report;
      if (!device || !report) continue;
      const key = `${scopeKey}:${i.id}`;
      const driverReport = driverForAccount(report, i);
      const due = autoTestDue({
        enabled: i.enabled,
        runs: runsOn(i.driver),
        online: device.online,
        reportAt: report.at,
        installed: driverReport?.installed,
        signedIn: driverReport?.signedIn,
        check: view.checks[key],
      });
      if (!due || tried.current.get(key) === report.at) continue;
      tried.current.set(key, report.at);
      void testOne(scopeKey, i.id);
      return; // one at a time: the next one starts when this one ends
    }
  }, [read, view, checking, pending, isAdmin, me, testOne, signingIn, batching]);

  if (!view && providers.error)
    return (
      <Section title="Providers">
        <Card>
          <ErrorRow title="Could not load AI providers" detail={providers.error} retry={refreshAll} />
        </Card>
      </Section>
    );
  if (!view || !me)
    return (
      <Section title="Providers">
        <Card>
          <LoadingRow />
        </Card>
      </Section>
    );

  const devices = view.devices;
  const { toOwn, editing, readOnly, jobs: hasJobs, usage: hasUsage } = providerPages(view, isAdmin);
  const scope: Scope = toOwn ? me.username : "workspace";
  // the set the server shares (it runs the admins' jobs and the background work) is named, so it is not taken for the admin's own
  const title = team && !toOwn ? "Server providers" : "Providers";
  // one tab per Mac: a Mac that paired twice (the app and the worker) is one tab holding the AIs of both records
  const allGroups = groupComputers(devices, me.username);
  // a tab is a computer that can do something here: it is online, or it already holds an AI of this set. A computer that
  // is offline with no AI on it (an old pairing) stays on Settings → Devices, where it can be removed.
  const holdsAi = (ids: string[]) => (editing?.instances ?? []).some((i) => ids.includes(deviceOf(i)));
  const useful = allGroups.filter((g) => g.records.some((r) => r.online) || holdsAi(g.records.map((r) => r.id)));
  const groups = useful.length ? useful : allGroups;
  const requested = sub ? editing?.instances.find((i) => i.id === sub) : undefined;
  const groupFor = (id?: string) => groups.find((g) => g.records.some((r) => r.id === id));
  const defaultDevice = editing?.instances.find((i) => i.id === editing.default.instance)?.device;
  const tabGroup = groupFor(requested?.device) ?? groupFor(tab ?? undefined) ?? groupFor(defaultDevice) ?? groupFor(thisMacDevice()) ?? groups[0] ?? null;
  const tabDevice = tabGroup?.primary ?? null;
  const listed = readOnly ? [] : (editing?.instances ?? []).filter((i) => !!tabGroup && tabGroup.records.some((r) => r.id === deviceOf(i)));
  const onDevice = (i: ProviderInstance) => devices.some((d) => d.id === deviceOf(i));
  const orphans = readOnly || !editing ? [] : editing.instances.filter((i) => !onDevice(i));
  const detailInst = readOnly || !editing ? undefined : sub ? requested : (listed.find((i) => i.id === editing.default.instance) ?? listed[0] ?? orphans[0]);
  const addGroup = groupFor(adding?.computer);
  const addComputer = addGroup?.primary;
  const localHere = !!localAi?.local;

  const reportOf = (i: ProviderInstance) => devices.find((d) => d.id === deviceOf(i))?.report ?? null;
  const lastCheck = (i: ProviderInstance) => view.checks[`${scope}:${i.id}`];
  const checkOf = (i: ProviderInstance) => {
    const check = lastCheck(i);
    if (check?.model === undefined || !editing) return check;
    return check.model === effectiveSelection(editing, i, modelsOf(view, i)).model ? check : undefined;
  };
  const statusOf = (i: ProviderInstance): ProviderStatus => {
    if (!readOnly && !onDevice(i)) return { tone: "attention", text: "Needs a computer" };
    // while a test runs the status stays what it was: the detail's title says "Testing…" and its help lines stay put
    return providerStatus({
      enabled: i.enabled,
      runs: runsOn(i.driver),
      online: devices.find((d) => d.id === deviceOf(i))?.online ?? true,
      report: !!reportOf(i) && usesReportedTool(i),
      found: driverForAccount(reportOf(i), i),
      reportAt: reportOf(i)?.at,
      check: checkOf(i),
    });
  };
  if (saves.current === 0) editingRef.current = editing;

  // The workspace save returns settings alone. Drop the old program's check here as well as on the server.
  const editedView = (v: ProvidersView, settings: ProviderSettings): ProvidersView => {
    const previous = toOwn ? v.own : v.workspace?.settings;
    const checks = { ...v.checks };
    for (const old of previous?.instances ?? []) {
      const current = settings.instances.find((i) => i.id === old.id);
      if (!current || !sameProviderLaunch(old, current)) delete checks[`${scope}:${old.id}`];
    }
    const kept = retainedJobChecks(v.jobChecks?.[scope] ?? [], previous?.instances ?? [], settings);
    const updated = { ...v, checks, jobChecks: { ...v.jobChecks, [scope]: kept } };
    return toOwn ? { ...updated, own: settings } : v.workspace ? { ...updated, workspace: { ...v.workspace, settings } } : v;
  };

  // Saves the whole set and shows the change at once. Throws a sentence when it can't save; reverts first.
  const saveSet = async (next: ProviderSettings) => {
    editingRef.current = next;
    setPending(editedView(view, next));
    saves.current++;
    // A fast second edit already includes the first. Write them in that order too.
    const previous = saveQueue.current;
    let release!: () => void;
    saveQueue.current = new Promise<void>((resolve) => { release = resolve; });
    try {
      await previous;
      if (!toOwn) {
        const saved = await saveWorkspace(next);
        setView((v) => v && editedView(v, saved));
      } else {
        setView(await saveOwn(next));
      }
    } finally {
      // the last save to end drops the override: the saved copy then holds what the server kept (or, after a failure, what it had)
      release();
      if (--saves.current === 0) setPending(null);
    }
  };
  const save = (next: ProviderSettings) => markSave(saveSet(next)).catch((e) => saveFailed(msg(e)));
  // A job on the person's own key is kept in their own set (it is what answers them): an admin on the team's set gets
  // a copy of it as their own, as a Descriptions pick does (Media Library → Models).
  const saveMine = (next: ProviderSettings) => (toOwn ? save(next) : markSave(saveOwn(next).then(setView)).catch((e) => saveFailed(msg(e))));

  // Changes one AI's fields and saves. The Default shows the AI's model, thinking level and mode while it is the Default.
  const patch = (inst: ProviderInstance, p: Partial<ProviderInstance>) => {
    const base = editingRef.current;
    if (!base) return;
    let next = withInstance(base, inst.id, p);
    if (base.default.instance === inst.id && (p.model !== undefined || p.effort !== undefined || p.mode !== undefined)) {
      const nextDefault = {
        ...next.default,
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(p.effort ? { effort: p.effort } : {}),
        ...(p.mode !== undefined ? { mode: p.mode || undefined } : {}),
      };
      next = { ...next, default: nextDefault };
    }
    const saving = save(next);
    // The workspace save returns settings only. Reload derived catalogs after changing a login or its custom list.
    if (!toOwn && ("customModels" in p || "home" in p || "device" in p || "binaryPath" in p)) {
      void saving.then(() => refreshProviders()).catch(() => {});
    }
  };
  patchLatest.current = patch;

  const refreshModels = async (inst: ProviderInstance) => {
    if (refreshingModels) return;
    const key = `${scope}:${inst.id}`;
    setRefreshingModels(key);
    try {
      const res = await refreshProviderModels(scope, inst.id);
      // The same report carries status and catalogs for the other providers on this computer.
      await refreshProviders().catch(() => {});
      const current = editingRef.current?.instances.find((i) => i.id === inst.id);
      if (!current || current.device !== inst.device || current.home !== inst.home || current.driver !== inst.driver) return;
      setView((v) =>
        v
          ? {
              ...v,
              models: { ...v.models, [key]: res.models },
              modelInfo: { ...(v.modelInfo ?? {}), [key]: res.modelInfo },
            }
          : v,
      );
    } catch (e) {
      saveFailed(msg(e));
    } finally {
      setRefreshingModels((current) => current === key ? null : current);
    }
  };

  const remove = (inst: ProviderInstance) => {
    const base = editingRef.current;
    if (!base) return;
    navigate("/settings/providers");
    void save(removeInstanceFrom(base, inst.id));
  };

  const runCheck = (inst: ProviderInstance) => {
    setBatch(null);
    if (!updatesState?.running) clearUpdates();
    if (signingIn?.scope === scope && signingIn.inst.id === inst.id) setSigningIn(null);
    return testOne(scope, inst.id);
  };

  // The Mac app's bridge (TitleBar.swift, handler "signIn") opens the CLI's sign-in (Terminal, or the browser for Muse Code), then the page re-reads.
  const signIn = (inst: ProviderInstance) => {
    if (signInBusy === inst.id) return;
    (window as unknown as { webkit?: { messageHandlers?: { signIn?: { postMessage: (m: unknown) => void } } } }).webkit?.messageHandlers?.signIn?.postMessage({
      driver: inst.driver,
      home: inst.home ?? "",
    });
    setSigningIn({ inst, scope });
    setSignInBusy(inst.id);
  };
  const onThisMac = (id?: string) => {
    const group = groupFor(id);
    const here = thisMacDevice();
    return !!group && (here ? group.records.some((r) => r.id === here) : localHere && allGroups.length === 1);
  };
  // on an own-computer install the app signs in and installs the tool itself (the local routes)
  const signInHere = (inst: ProviderInstance) => {
    if (signInBusy === inst.id) return;
    setSigningIn({ inst, scope });
    setSignInBusy(inst.id);
    void localSignIn(inst.driver as CliId | "antigravity", inst.home).then(
      (r) => {
        if (!r.ok) {
          setSigningIn((cur) => (cur?.inst === inst ? null : cur));
          setSignInBusy((cur) => (cur === inst.id ? null : cur));
          saveFailed(r.message ?? "Could not start the sign-in.");
        }
      },
      (e) => {
        setSigningIn((cur) => (cur?.inst === inst ? null : cur));
        setSignInBusy((cur) => (cur === inst.id ? null : cur));
        saveFailed(msg(e));
      },
    );
  };
  // Prefer the Mac installer when available. Older local windows can still use the server.
  const canInstall = (driver: Driver, device?: string) => isLocalCli(driver) && onThisMac(device) && (localHere || macInstall);
  const signInFor = (driver: Driver, device?: string) => {
    if (!onThisMac(device)) return undefined;
    if (localHere && isLocalCli(driver)) return signInHere;
    if (thisMacDevice() && SIGN_IN_DRIVERS.includes(driver)) return signIn;
  };
  /** One installer per program. */
  const runInstall = (driver: Driver): Promise<true | string> => {
    const inflight = installingRef.current.get(driver);
    if (inflight) return inflight;
    const id = driver as CliId | "antigravity";
    const task = (async (): Promise<true | string> => {
      setInstalls((s) => ({ ...s, [driver]: null }));
      // Antigravity downloads about 100 MB from Google: poll progress so download %, unpacking, and verification stay live
      const progress = macInstall ? aiInstallProgressOnMac : localInstallProgress;
      const poll =
        driver === "antigravity"
          ? window.setInterval(() => void progress().then((p) => setInstalls((s) => (driver in s ? { ...s, [driver]: p } : s)), () => {}), 500)
          : 0;
      try {
        if (macInstall || !localHere) return await installAiOnMac(id);
        const r = await localInstall(id);
        return r.ok || (r.message ?? "Could not install it.");
      } catch (e) {
        return msg(e);
      } finally {
        window.clearInterval(poll);
        await Promise.allSettled([refreshProviders(), ...(localHere ? [refreshLocal()] : [])]);
        installingRef.current.delete(driver);
        setInstalls(({ [driver]: _, ...rest }) => rest);
      }
    })();
    installingRef.current.set(driver, task);
    return task;
  };
  // installed = switched on: it could not be switched on before
  const installHere = async (inst: ProviderInstance) => {
    if (installingRef.current.has(inst.driver)) return;
    const r = await runInstall(inst.driver);
    if (r !== true) saveFailed(r);
    else if (!inst.enabled) patchLatest.current(inst, { enabled: true });
  };
  const installLabel = (driver: string) => (driver in installs ? formatInstallProgress(installs[driver]) : undefined);
  const installButton = (inst: ProviderInstance) => (
    <Button size="sm" variant="outline" disabled={batching || inst.driver in installs} onClick={() => void installHere(inst)}>
      {installLabel(inst.driver) ?? "Install"}
    </Button>
  );
  const deleteProgram = async () => {
    try {
      await localRemoveProgram();
    } catch (e) {
      saveFailed(msg(e));
    } finally {
      refreshAll();
    }
  };

  const addAi = async (deviceId: string, inst: ProviderInstance) => {
    if (!deviceId) throw new Error("Needs a computer");
    const base = editingRef.current;
    const home = (inst.home ?? "").trim();
    if (base?.instances.some((i) => i.device === deviceId && i.driver === inst.driver && (i.home ?? "") === home && i.preset === inst.preset && i.acp?.command === inst.acp?.command)) {
      throw new Error("This account is already added on this computer.");
    }
    const taken = (base?.instances ?? []).map((i) => i.id);
    const id = taken.includes(inst.id) ? instanceId(inst.driver, home, taken) : inst.id;
    const added = { ...inst, id, device: deviceId };
    await saveSet(addInstanceTo(base, added));
    // Saving server providers returns the settings only. Fetch the new account's own model list.
    if (!toOwn) await refreshProviders().catch(() => {});
    return added;
  };
  addLatest.current = addAi;

  const openAdd = () => {
    if (!tabDevice) navigate("/settings/devices?add=1");
    else setAdding({ computer: tabDevice.id });
  };

  const detailOpen = (inst: ProviderInstance) => `/settings/providers/${encodeURIComponent(inst.id)}`;
  const addDialog = adding && addGroup && addComputer && (
    <AddProviderDialog
      key={addComputer.id}
      deviceName={addComputer.name}
      report={addComputer.report ?? null}
      instances={(editing?.instances ?? []).filter((i) => addGroup.records.some((r) => r.id === i.device))}
      onClose={() => setAdding(null)}
      onAdd={(inst) => addLatest.current(addComputer.id, inst)}
      onAdded={(inst) => {
        setTab(addComputer.id);
        navigate(detailOpen(inst));
      }}
      onBackgroundError={saveFailed}
      canInstall={(d) => canInstall(d, addComputer.id)}
      onInstall={(d) => runInstall(d)}
      installing={(d) => installLabel(d)}
      signInFor={(driver) => signInFor(driver, addComputer.id)}
    />
  );

  // Keep the wizard mounted while a member's first save replaces the team view.
  const withDialog = (page: ReactNode) => <>{page}{addDialog}</>;

  // A bookmark can outlive the last provider or computer. Keep both old row links focusable.
  const page = desktop && !sub ? params.get("view") : null;
  if ((page === "jobs" && !hasJobs) || (page === "usage" && !hasUsage)) {
    const jobsPage = page === "jobs";
    const setup = !devices.length ? "Add a computer" : "Add a provider";
    return withDialog(
      <Section id={jobsPage ? "tool-ai" : "usage-page"} title={jobsPage ? "AI by job" : "Plan and usage"}>
        <Card>
          <Row
            id={jobsPage ? "default-ai" : "your-plan"}
            title={!devices.length ? "No computer connected" : "No provider configured"}
            description={jobsPage ? `${setup} to choose which AI handles each job.` : `${setup} to see your plan and usage.`}
            control={<Button asChild size="sm" variant="outline"><Link replace to="/settings/providers">Set up providers</Link></Button>}
          />
        </Card>
      </Section>,
    );
  }

  // ---- a member: what they use, read-only (their own set is the only one they edit) ----
  if (readOnly) {
    const team = view.teamAi;
    return withDialog(
      <Section id="add-provider" title="Providers">
        <Card>
          {team ? (
            <TeamBudgetRow team={team} description="Content Workshop needs an AI provider." onAdd={() => openAdd()} />
          ) : (
            <>
              <EmptyRow title="No AI provider" />
              <div className="px-3 pb-3 sm:px-4">
                <Button size="sm" variant="outline" onClick={() => openAdd()}>
                  <Plus /> Add provider
                </Button>
              </div>
            </>
          )}
        </Card>
      </Section>
    );
  }

  // ---- empty: no computer paired yet ----
  if (devices.length === 0) {
    if (localHere && localAi) {
      return (
        <Section id="add-provider" title={title}>
          <Card>
            <LocalAiRows rows={localAi.rows.filter((r) => r.kind === "cli")} device={thisMacDevice() ?? ""} onChanged={refreshAll} />
          </Card>
          <LocalModelRow />
        </Section>
      );
    }
    if (!localAi) {
      return (
        <Section id="add-provider" title={title}>
          <Card>
            <LoadingRow />
          </Card>
        </Section>
      );
    }
    return (
      <Section id="add-provider" title={title}>
        <Card>
          <EmptyRow title="Needs a computer" />
          <div className="px-3 pb-3 sm:px-4">
            <Button asChild size="sm" variant="outline">
              <Link to="/settings/devices?add=1">Add computer</Link>
            </Button>
          </div>
        </Card>
        <LocalModelRow />
      </Section>
    );
  }

  const detailStatus = detailInst && statusOf(detailInst);
  const startSignIn = detailInst && detailStatus?.action === "sign-in" && signInFor(detailInst.driver, detailInst.device);
  const refreshTarget = detailInst && listed.includes(detailInst) ? detailInst : listed[0];
  const lastReport = tabDevice?.report?.at;
  const makeDefault = (selection: Selection) => {
    const base = editingRef.current;
    if (!base) return;
    // Remember the departing provider's choices. For edits to the same provider, also clear its old mode.
    const { instance, model, effort, mode } = selection.instance === base.default.instance ? selection : base.default;
    const next = withInstance(base, instance, { model, effort, mode });
    void save({ ...next, default: selection });
  };
  const onTab = (id: string) => {
    setTab(id);
    if (sub) navigate("/settings/providers");
  };

  const providerRow = (inst: ProviderInstance) => {
    const status = statusOf(inst);
    const model = editing && effectiveSelection(editing, inst, modelsOf(view, inst)).model;
    return (
      <ProviderInstanceCard
        key={inst.id}
        inst={inst}
        desktop={desktop}
        tested={checkOf(inst)?.ok}
        status={status}
        checking={checking === `${scope}:${inst.id}`}
        version={shortVersion(reportOf(inst)?.drivers.find((d) => d.driver === inst.driver)?.version)}
        selected={detailInst?.id === inst.id}
        isDefault={editing?.default.instance === inst.id}
        model={model ? modelDisplayName(model, modelInfoOf(view, inst).find((m) => m.id === model)) : "Tool default"}
        href={detailOpen(inst)}
        action={status.action === "install" && canInstall(inst.driver, deviceOf(inst)) ? installButton(inst) : undefined}
        onToggle={onDevice(inst) ? (on) => patch(inst, { enabled: on }) : undefined}
      />
    );
  };

  const editor = (
    <div className="provider-editor" key={detailInst?.id ?? tabDevice?.id}>
      {detailInst && editing && detailStatus ? (
        <ProviderDetail
          inst={detailInst}
          status={detailStatus}
          fallbacks={view.fallbacks?.[`${scope}:${detailInst.id}`]}
          check={checkOf(detailInst)}
          checking={checking === `${scope}:${detailInst.id}`}
          canTest={!!devices.find((d) => d.id === deviceOf(detailInst))?.online && checking === null && !pending && !batching}
          models={modelsOf(view, detailInst)}
          modelInfo={modelInfoOf(view, detailInst)}
          selection={effectiveSelection(editing, detailInst, modelsOf(view, detailInst))}
          isDefault={editing.default.instance === detailInst.id}
          onMakeDefault={onDevice(detailInst) && detailInst.enabled ? () => {
            const selection = effectiveSelection(editing, detailInst, modelsOf(view, detailInst));
            makeDefault({ instance: detailInst.id, ...selection });
          } : undefined}
          signedIn={driverForAccount(reportOf(detailInst), detailInst)?.signedIn}
          computer={devices.find((d) => d.id === detailInst.device)?.name}
          version={shortVersion(reportOf(detailInst)?.drivers.find((d) => d.driver === detailInst.driver)?.version)}
          source={onThisMac(detailInst.device) && usesReportedTool(detailInst) ? localAi?.rows.find((r) => r.id === detailInst.driver) : undefined}
          computers={!onDevice(detailInst) ? devices.map((d) => ({ id: d.id, name: d.name })) : undefined}
          computerNote={!onDevice(detailInst) && deviceOf(detailInst) ? "Computer removed" : undefined}
          backTo={desktop ? undefined : "/settings/providers"}
          onChange={(p) => patch(detailInst, p)}
          onTest={() => void runCheck(detailInst)}
          onRefreshModels={onDevice(detailInst) ? () => void refreshModels(detailInst) : undefined}
          refreshingModels={refreshingModels === `${scope}:${detailInst.id}`}
          onSignIn={startSignIn ? () => startSignIn(detailInst) : undefined}
          signingIn={signInBusy === detailInst.id}
          install={detailStatus.action === "install" && canInstall(detailInst.driver, deviceOf(detailInst)) ? installButton(detailInst) : undefined}
          onMove={onDevice(detailInst) ? undefined : (id) => patch(detailInst, { device: id })}
          onRemove={() => remove(detailInst)}
          onDeleteProgram={localHere && onThisMac(detailInst.device) && detailInst.driver === "antigravity" && reportOf(detailInst)?.drivers.find((d) => d.driver === "antigravity")?.installed ? () => void deleteProgram() : undefined}
        />
      ) : (
        <div className="space-y-3 p-6 text-sm text-muted-foreground">
          <p>{sub ? "Provider not found" : `No providers added on ${tabDevice?.name ?? "this computer"}.`}</p>
          {sub && !desktop && <Button asChild size="sm" variant="outline"><Link to="/settings/providers">Back</Link></Button>}
        </div>
      )}
    </div>
  );
  const fallbacks = (
    <>
      <LocalModelRow />
      {view.teamAi && (
        <div>
          <Card>
            <TeamBudgetRow team={view.teamAi} description="Used when no AI provider can run." />
          </Card>
        </div>
      )}
    </>
  );
  const jobs = (
    <>
      {editing && editing.instances.length > 0 && (
        <div>
          <Section id="tool-ai" title={desktop ? "Job assignments" : "AI by job"}>
            <Card>
              <PickRow
                id="default-ai"
                title="Default"
                sel={editing.default}
                set={editing}
                listModels={(i) => modelsOf(view, i)}
                listModelInfo={(i) => modelInfoOf(view, i)}
                checkOf={lastCheck}
                deviceNameOf={(i) => devices.find((d) => d.id === i.device)?.name}
                onChange={(v) => v && makeDefault(v)}
              />
              {JOBS.map((j) => (
                <PickRow
                  key={j.id}
                  title={j.label}
                  recommend={j.recommend}
                  sel={editing.jobs[j.id]}
                  fallback={editing.default}
                  set={editing}
                  ownKey={
                    // once they added their own key, and never Content Workshop, which has no API-key path
                    ownAnthropicKey && j.id !== "workshop"
                      ? { on: toOwn && !!editing.keyJobs?.includes(j.id), pick: () => void saveMine({ ...editing, keyJobs: [...(editing.keyJobs ?? []).filter((k) => k !== j.id), j.id] }) }
                      : undefined
                  }
                  listModels={(i) => modelsOf(view, i)}
                  listModelInfo={(i) => modelInfoOf(view, i)}
                  checkOf={(i) => checkForJob(view, scope, editing, i, j.id)}
                  deviceNameOf={(i) => devices.find((d) => d.id === i.device)?.name}
                  onChange={(v) => {
                    const jobs = { ...editing.jobs };
                    if (v) jobs[j.id] = v;
                    else delete jobs[j.id];
                    // a pick of a connected AI (or Default) takes the job off the person's own key
                    void save({ ...editing, jobs, keyJobs: (editing.keyJobs ?? []).filter((k) => k !== j.id) });
                  }}
                />
              ))}
            </Card>
          </Section>
        </div>
      )}
    </>
  );
  const usage = (
    <div>
      <Section
        id="usage-page"
        title={desktop ? "Plan and usage" : "Usage"}
        action={
          <Button size="xs" variant="ghost" asChild>
            <Link to="/usage">
              {desktop ? "Open usage" : "Open"} <ArrowUpRight className="size-3" />
            </Link>
          </Button>
        }
      >
        <Card>
          <YourPlan />
        </Card>
      </Section>
    </div>
  );

  // Test every login, but update a shared executable just once, on the Mac running this window.
  const enabled = !readOnly && !me.viewOnly ? editing?.instances.filter((i) => i.enabled) ?? [] : [];
  const tests = enabled.filter((i) => runsOn(i.driver) && devices.some((d) => d.id === deviceOf(i) && d.online) &&
    driverForAccount(reportOf(i), i)?.installed !== false);
  const updateLogins = enabled.filter((i) => desktop && usesReportedTool(i) && onThisMac(i.device) &&
    reportOf(i)?.drivers.some((d) => d.driver === i.driver && d.installed));
  const updates = [...new Set(updateLogins.map((i) => i.driver).filter(canUpdateProgram))];
  const hasKey = toOwn && ownAnthropicKey;
  targets.current = { scope, view, tests, updates, hasKey };
  const busy = batching || !!checking || !!pending || readingStatus || !!refreshingModels || Object.keys(installs).length > 0;
  const canUpdate = updates.length > 0 && (localHere || macUpdate);
  const testing = enabled.find((i) => checking === `${scope}:${i.id}`);
  const runTests = async () => {
    if (busy || !editing) return;
    clearUpdates();
    const items = testTargets(editing, tests, (i) => modelsOf(view, i), hasKey);
    const issues: string[] = [];
    const limits: string[] = [];
    let passed = 0;
    let skipped = enabled.length - tests.length;
    for (const [index, item] of items.entries()) {
      const latest = targets.current;
      if (!latest || latest.scope !== scope) return;
      const { instance: inst, name, job, pick } = item;
      const stillSelected = () => {
        const set = editingRef.current;
        if (!set || targets.current?.scope !== scope) return false;
        const current = targets.current.tests.find((i) => i.id === inst.id);
        if (!current || !sameProviderLaunch(current, inst) || (!pick.mode && current.mode !== inst.mode)) return false;
        const selection = job ? set.jobs[job] : effectiveSelection(set, current, modelsOf(targets.current.view, current));
        return !!selection && (!job || (set.jobs[job]?.instance === inst.id && !usesJobKey(set, job, targets.current.hasKey))) && samePick(selection, pick);
      };
      if (!stillSelected()) { skipped++; continue; }
      setBatch({ running: "test", text: `Testing ${name} · ${index + 1} of ${items.length}` });
      const report = reportOf(inst);
      if (report) tried.current.set(`${scope}:${inst.id}`, report.at);
      let result: true | string | { note: string } | undefined;
      if (job) {
        try {
          const r = await checkProvider(scope, inst.id, job);
          if (!stillSelected() || r.model !== pick.model) { skipped++; continue; }
          const selection = { ...pick, instance: inst.id };
          setView((v) => v && stillSelected() ? { ...v, jobChecks: {
            ...v.jobChecks, [scope]: withJobCheck(v.jobChecks?.[scope] ?? [], selection, r),
          } } : v);
          result = !r.ok ? r.error || "Test failed" : r.note ? { note: r.note } : true;
        } catch (e) { result = msg(e); }
      } else result = await testOne(scope, inst.id, true);
      if (result === undefined || !stillSelected()) skipped++;
      else if (result === true) passed++;
      else if (typeof result === "object") limits.push(`${name} · ${result.note}`);
      else issues.push(`${name} · ${result}`);
    }
    if (targets.current?.scope !== scope) return;
    const text = [`${passed} passed`, issues.length && `${issues.length} failed`, limits.length && `${limits.length} at limit`,
      skipped && `${skipped} skipped`, ...limits].filter(Boolean).join(" · ");
    setBatch({ text, issues });
  };

  const runUpdates = (items: UpdateId[]) => {
    if (busy) return;
    setBatch(null);
    void updatePrograms({
      user: me.username, scope, items, native: macUpdate,
      logins: (id) => {
        const latest = targets.current;
        if (latest && (latest.scope !== scope || !latest.updates.includes(id))) return [];
        const cached = readCached<ProvidersView>(me.username, "/api/providers");
        const set = latest ? editingRef.current : toOwn ? cached?.own : cached?.workspace?.settings;
        return updateLogins.filter((i) => i.driver === id && set?.instances.some(
          (j) => j.enabled && j.id === i.id && sameProviderLaunch(i, j))).map((i) => i.id);
      },
      refresh: () => Promise.allSettled([refreshProviders(), ...(localHere ? [refreshLocal()] : [])]),
    });
  };
  const progress = updatesState?.scope === scope && updatesState.user === me.username ? updatesState : null;
  const steps = progress?.steps ?? [];
  const retry = steps.filter((s) => s.result?.ok === false && updates.includes(s.id)).map((s) => s.id);
  const failed = steps.filter((s) => s.result?.ok === false).length;
  const skipped = steps.filter((s) => s.result?.skipped).length;
  const completed = steps.filter((s) => s.result).length;
  const updateSummary = !progress ? null : progress.running ? `Updating · ${completed} of ${steps.length} complete`
    : [`${completed - failed - skipped} up to date`, failed && `${failed} failed`, skipped && `${skipped} skipped`].filter(Boolean).join(" · ");
  const actions = enabled.length > 0 && (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
      <Button size="sm" variant="outline" disabled={busy || !tests.length}
        title="One short request per login and distinct job selection" onClick={() => void runTests()}>
        <Stethoscope className="size-3.5" /> Test all
      </Button>
      {canUpdate && (
        <Button size="sm" variant="outline" disabled={busy}
          title={updates.map((id) => DRIVERS.find((d) => d.id === id)?.label ?? id).join(", ")} onClick={() => runUpdates(updates)}>
          <Download className="size-3.5" /> Update all
        </Button>
      )}
      <div role="status" className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">
        {updateSummary ?? batch?.text ?? (testing ? `Testing ${testing.name}…` : !tests.length ? "No providers available to test." :
          canUpdate ? "Tests include job assignments. Updates run on this Mac." : "Tests include job assignments.")}
      </div>
      {retry.length > 0 && !progress?.running && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => runUpdates(retry)}>Retry failed</Button>
      )}
      {steps.length > 0 && (
        <ul className="basis-full space-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {steps.map(({ id, result: r, progress: status, refreshFailed }) => {
            const name = DRIVERS.find((d) => d.id === id)?.label ?? id;
            const version = [...new Set([shortVersion(r?.before), shortVersion(r?.after)].filter(Boolean))].join(" → ");
            const detail = r?.skipped ? r.message ?? (r.manager === "App" ? `Update ${r.skipped} to update ${name}` : r.skipped) : r?.ok === false ? r.message || "Could not update" : status;
            return <li key={id} className={r?.ok === false ? "text-destructive" : undefined}>
              {[name, detail, r?.manager, version, refreshFailed && "Could not refresh models"].filter(Boolean).join(" · ")}
            </li>;
          })}
        </ul>
      )}
      {!!batch?.issues?.length && (
        <ul className="basis-full space-y-1 text-xs text-destructive [overflow-wrap:anywhere]">
          {batch.issues.map((issue, i) => <li key={i}>{issue}</li>)}
        </ul>
      )}
    </div>
  );

  // On the Mac, one list across computers. A provider owns the whole page while editing it.
  if (desktop) {
    if (sub) {
      return withDialog(
        <div className="mac-provider-detail">
          <Link className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground" to="/settings/providers" replace>
            <ArrowLeft className="size-4" /> All providers
          </Link>
          {editor}
        </div>,
      );
    }
    const active = page === "usage" || page === "jobs" ? page : "providers";
    const refreshStatus = async () => {
      setReadingStatus(true);
      try {
        // A report covers every account on the computer. Wait for all reports, even if one computer fails.
        const reports = await Promise.allSettled(groups.map(async ({ records }) => {
          const target = editing?.instances.find((i) => records.some((r) => r.online && r.id === deviceOf(i)));
          if (!target) return;
          return refreshProviderModels(scope, target.id);
        }));
        await refreshProviders();
        const missed = groups.filter((_, i) => {
          const report = reports[i];
          return report.status === "rejected" || report.value?.requestedRemote === false;
        });
        if (missed.length) saveFailed(`No new report from ${missed.map((g) => g.primary.name).join(", ")}.`);
      } catch (e) {
        saveFailed(msg(e));
      } finally {
        setReadingStatus(false);
      }
    };
    return withDialog(
      <div className="mac-providers">
        {active === "providers" && (
          <PageAction>
            <Button size="sm" variant="ghost" disabled={busy} onClick={refreshStatus}>
              <RefreshCw className={cn("size-3.5", readingStatus && "animate-spin")} />
              {readingStatus ? "Refreshing…" : "Refresh status"}
            </Button>
          </PageAction>
        )}
        <nav aria-label="Provider settings" className="mac-provider-tabs">
          <Link replace to="/settings/providers" aria-current={active === "providers" ? "page" : undefined}>{title === "Providers" ? "Personal providers" : title}</Link>
          {hasJobs && <Link replace to="/settings/providers?view=jobs" aria-current={active === "jobs" ? "page" : undefined}>AI by job</Link>}
          <Link replace to="/settings/providers?view=usage" aria-current={active === "usage" ? "page" : undefined}>Usage</Link>
        </nav>
        {active === "jobs" ? jobs : active === "usage" ? usage : (
          <div className="space-y-6" data-settings-row="add-provider">
            {actions}
            {groups.map(({ primary, records }) => {
              const rows = (editing?.instances ?? []).filter((i) => records.some((d) => d.id === deviceOf(i)));
              const online = records.some((d) => d.online);
              return (
                <Section
                  key={primary.id}
                  title={<span className="flex items-center gap-2"><Monitor className="size-4 shrink-0" />{primary.name}
                    {!online && <Status tone="attention">Offline</Status>}
                  </span>}
                  action={
                    <Button size="sm" variant="outline" disabled={batching} onClick={() => setAdding({ computer: primary.id })}>
                      <Plus className="size-4" /> Add provider
                    </Button>
                  }
                >
                  <Card>{rows.length ? rows.map(providerRow) : <EmptyRow title="No providers" />}</Card>
                </Section>
              );
            })}
            {orphans.length > 0 && <Section title="Computer removed"><Card>{orphans.map(providerRow)}</Card></Section>}
            {fallbacks}
          </div>
        )}
      </div>,
    );
  }

  return withDialog(
    <div className="provider-settings space-y-8">
      <section className="space-y-2.5" data-settings-row="add-provider">
        <div className="flex min-h-7 items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <h2 className="text-base font-semibold">{title === "Providers" ? "AI providers" : title}</h2>
            <Button size="icon-xs" variant="ghost" aria-label="Add provider" title="Add provider" onClick={openAdd}>
              <Plus className="size-4" />
            </Button>
          </div>
          <Button
            variant="ghost" size="xs" className="text-muted-foreground" aria-label="Refresh provider status"
            title="Refresh provider status" aria-busy={!!refreshingModels} disabled={busy}
            onClick={() => refreshTarget ? void refreshModels(refreshTarget) : refreshAll()}
          >
            <RefreshCw className={cn("size-3.5", refreshingModels && "animate-spin")} />
            {refreshingModels ? "Refreshing…" : lastReport ? `Checked ${fmtAgo(lastReport)}` : "Refresh"}
          </Button>
        </div>
        {actions}
        {groups.length > 1 && (
          <Tabs value={tabDevice?.id ?? ""} onValueChange={onTab}>
            <TabsList aria-label="Computers" className="h-auto max-w-full flex-wrap justify-start">
              {groups.map(({ primary: d }) => (
                <TabsTrigger key={d.id} value={d.id} className="gap-1.5" title={d.name}>
                  <Monitor className="size-3.5" />
                  <span className="max-w-44 truncate">{d.name}</span>
                  {!d.online && <><StatusDot tone="attention" /><span className="sr-only">Offline</span></>}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
        <div className="provider-panel overflow-hidden rounded-xl border border-border/70 bg-card text-foreground" data-detail={!!sub}>
          <div className="provider-list divide-y divide-border/50 bg-muted/10">
            {[...listed, ...orphans].map(providerRow)}
            <button type="button" onClick={openAdd} className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              <Plus className="size-4" /> Add provider
            </button>
          </div>
          {editor}
        </div>
      </section>
      <div className="provider-overview space-y-8">
        {fallbacks}
        {jobs}
        {usage}
      </div>
    </div>
  );
}

/** Money as the page shows it: "$25", "$14.20". */
const money = (n: number) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);

/**
 * The team budget of a member (hosted): what they may spend on the team's API key this month and what they spent. Only
 * their own numbers. `onAdd`: a member with no provider of their own adds one from this row (elsewhere the section has
 * Add provider).
 */
function TeamBudgetRow({ team, description, onAdd }: { team: NonNullable<ProvidersView["teamAi"]>; description: string; onAdd?: () => void }) {
  const status = !team.ready ? (
    <Status tone="attention">Not set up on this server</Status>
  ) : team.left <= 0 ? (
    <Status tone="attention">Used up this month</Status>
  ) : (
    `${money(team.spentUsd)} of ${money(team.budgetUsd)} spent this month`
  );
  return (
    <Row
      title="Team budget"
      description={description}
      status={status}
      control={
        onAdd && (
          <Button size="sm" variant="outline" onClick={onAdd}>
            Add provider
          </Button>
        )
      }
    />
  );
}

/** The recommended engine's key for a job: added (in use alongside the provider), or the link to add it. */
function RecommendedKey({ env }: { env: NonNullable<(typeof JOBS)[number]["recommend"]>["key"] }) {
  const { data: keys } = useMyKeys();
  const k = Array.isArray(keys) ? keys.find((x) => x.env === env) : undefined;
  if (!k) return null;
  return k.set || k.server ? (
    <InUse>{k.name} key</InUse>
  ) : (
    <Status tone="attention">
      <Link to="/settings/keys" className="underline-offset-4 hover:underline">
        Needs a {k.name} key
      </Link>
    </Status>
  );
}

/**
 * One pick in AI by job: provider logo, health status, model, and thinking level in one searchable picker.
 * `sel` undefined on a job = inherits Default.
 */
function PickRow({
  id,
  title,
  sel,
  fallback,
  set,
  listModels,
  listModelInfo,
  checkOf,
  deviceNameOf,
  recommend,
  ownKey,
  onChange,
}: {
  id?: SearchRowId;
  ownKey?: { on: boolean; pick: () => void };
  title: string;
  /** an engine that does this job better than a provider (contracts JOBS): its reason, and whether its key is added */
  recommend?: (typeof JOBS)[number]["recommend"];
  sel?: Selection;
  /** a job's fallback: the Default it uses when it has no pick */
  fallback?: Selection;
  set: ProviderSettings;
  listModels: (i: ProviderInstance) => string[];
  listModelInfo?: (i: ProviderInstance) => ModelInfo[];
  checkOf: (i: ProviderInstance) => ProviderCheck | undefined;
  deviceNameOf: (i: ProviderInstance) => string | undefined;
  onChange: (v: Selection | undefined) => void;
}) {
  return (
    <Row
      id={id}
      title={title}
      description={recommend?.why}
      status={recommend ? <RecommendedKey env={recommend.key} /> : undefined}
      control={
        <JobAiPicker
          label={`${title}: AI provider`}
          sel={sel}
          fallback={fallback}
          set={set}
          listModels={listModels}
          listModelInfo={listModelInfo}
          checkOf={checkOf}
          deviceNameOf={deviceNameOf}
          ownKey={ownKey}
          onChange={onChange}
        />
      }
    />
  );
}
