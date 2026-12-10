import { groupComputers } from "./computers-group";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { ArrowUpRight, Plus } from "lucide-react";
import {
  addInstanceTo,
  DRIVERS,
  JOBS,
  removeInstanceFrom,
  runsOn,
  type Driver,
  type ModelInfo,
  type ProviderCheck,
  type ProviderInstance,
  type ProviderSettings,
  type ProvidersView,
  type Scope,
  type Selection,
} from "@contracts/providers";
import type { CliId } from "@contracts/local-ai";
import { hasTeam, useAuth } from "@/lib/auth";
import { aiInstallProgressOnMac, installAiOnMac, type InstallProgress } from "@/lib/thisMac";
import { autoTestDue, checkProvider, deviceOf, effectiveSelection, modelInfoOf, modelsOf, refreshProviderModels, saveOwn, saveWorkspace, thisMacDevice, useProviders } from "@/lib/providers";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { msg } from "./helpers";
import { AddProviderDialog, instanceId } from "./AddProviderDialog";
import { JobAiPicker } from "./JobAiPicker";
import { ProviderDetail } from "./ProviderDetail";
import { DriverMark, PROVIDER_ROW, ProviderInstanceCard, providerStatus, withInstance, type ProviderStatus } from "./ProviderInstanceCard";
import { isLocalCli, LocalAiRows, localInstall, localInstallProgress, localRemoveProgram, localSignIn, useLocalAi } from "./AiSetup";
import { LocalModelRow } from "./LocalModelRow";
import { YourPlan } from "./UsageSection";
import { ownKeySet, useMyKeys } from "./MyKeysSection";
import { InUse } from "./kit-controls";
import { Card, EmptyRow, ErrorRow, ListRow, LoadingRow, Row, Section, markSave, saveFailed, Status, StatusDot } from "./ui";
import type { SearchRowId } from "./search";

/** The tools the Mac app can start a sign-in for: in Terminal (the Mac's signInCommands), Muse Code's in the browser. */
const SIGN_IN_DRIVERS: string[] = ["claude", "codex", "grok", "musecode", "antigravity"];

/**
 * Settings → Providers. The computers that run AI are tabs on top. Under them is one bordered panel: on the left the
 * AI providers on the chosen computer and the tools it has installed and not yet added (each with Add); on the right
 * the chosen provider's settings. Below `lg` the panel shows one or the other (`sub` = the provider's id is its own
 * page). Add provider is beside the section's title. The section is titled "Server providers" while a hosted server's
 * admin with no providers of their own edits the set the server shares. "AI by job" sets the Default and each job's
 * pick, every row open. A member sees what they use: their own providers, or the team budget. On an own-computer
 * install with no Mac app paired, the list is the AI apps found on this computer (the same source as Headless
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

export function ProvidersSection({ sub }: { sub?: string }) {
  const navigate = useNavigate();
  const me = useAuth((s) => s.me);
  const team = useAuth((s) => hasTeam(s.kind));
  const isAdmin = me?.role === "admin";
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
  const [adding, setAdding] = useState<{ driver?: Driver } | null>(null);
  const [params, setParams] = useSearchParams();
  // `?add=1` opens Add provider once, where the page has that button (a computer, and a set this account edits), then the parameter goes
  useEffect(() => {
    if (params.get("add") !== "1" || !view || !me) return;
    if (view.devices.length && (isAdmin || view.own)) setAdding({});
    setParams((p) => (p.delete("add"), p), { replace: true });
  }, [params, setParams, view, me, isAdmin]);
  const [checking, setChecking] = useState<string | null>(null);
  const [refreshingModels, setRefreshingModels] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  /** short click cooldown for Sign in (clears on window focus or after 4 s) so closing OAuth/Terminal never locks retry for 3 min */
  const [signInBusy, setSignInBusy] = useState<string | null>(null);
  /** each install that runs, keyed by driver so row, detail, and Add provider share one busy state */
  const [installs, setInstalls] = useState<Record<string, InstallProgress | null>>({});
  const installingRef = useRef<Map<string, Promise<true | string>>>(new Map());
  // the Mac app installs an AI on this Mac for a window on any server (a Mac app from before it could, or a browser: no)
  const [macInstall, setMacInstall] = useState(false);
  // an install can take an hour: what it switches on or adds afterwards goes through the page's latest set, not the one it started with
  const patchLatest = useRef<(inst: ProviderInstance, p: Partial<ProviderInstance>) => void>(() => {});
  const addLatest = useRef<(deviceId: string, inst: ProviderInstance) => Promise<void>>(async () => {});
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
      const active = p?.active;
      if (!active || installingRef.current.has(active)) return;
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
  const expecting = waiting || !!signingIn;
  useEffect(() => {
    if (!expecting) return;
    window.addEventListener("focus", refreshAll);
    return () => window.removeEventListener("focus", refreshAll);
  }, [expecting, refreshAll]);
  useEffect(() => {
    if (!signingIn || !view) return;
    const found = view.devices.find((d) => d.id === thisMacDevice())?.report?.drivers.find((d) => d.driver === signingIn);
    const localRow = localAi?.rows.find((r) => r.id === signingIn);
    if (found?.signedIn || localRow?.signedIn) {
      setSigningIn(null);
      setSignInBusy((cur) => (cur === signingIn ? null : cur));
    }
  }, [view, localAi, signingIn]);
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
  const testOne = useCallback(async (scopeKey: string, id: string) => {
    const key = `${scopeKey}:${id}`;
    setChecking(key);
    try {
      const result: ProviderCheck = await checkProvider(scopeKey as Scope, id);
      setView((v) => (v ? { ...v, checks: { ...v.checks, [key]: result } } : v));
    } catch (e) {
      saveFailed(msg(e));
    } finally {
      setChecking(null);
    }
  }, [setView]);
  useEffect(() => {
    if (!read || !view || !me || checking) return;
    const ownSet = !isAdmin || !!view.own;
    const set = ownSet ? view.own : (view.workspace?.settings ?? null);
    const scopeKey = ownSet ? me.username : "workspace";
    for (const i of set?.instances ?? []) {
      const device = view.devices.find((d) => d.id === deviceOf(i));
      const report = device?.report;
      if (!device || !report) continue;
      const key = `${scopeKey}:${i.id}`;
      const driverReport = report.drivers.find((d) => d.driver === i.driver);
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
  }, [read, view, checking, isAdmin, me, testOne]);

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
  // the team's AI answers a member who has none of their own; it is shown, not edited
  const readOnly = !isAdmin && !view.own;
  // The page edits the set that answers this account: its own when it has one (an admin's own answers it first, so the
  // team's set would look empty); otherwise an admin edits the team's. A member's own set is the only one they edit.
  const toOwn = !isAdmin || (view.own?.instances.length ?? 0) > 0;
  const editing: ProviderSettings | null = toOwn ? view.own : (view.workspace?.settings ?? null);
  const shown: ProviderSettings | null = editing ?? (readOnly ? (view.workspace?.settings ?? null) : null);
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
  const tabGroup = groups.find((g) => g.records.some((r) => r.id === tab)) ?? groups[0] ?? null;
  const tabDevice = tabGroup?.primary ?? null;
  const listed = readOnly ? [] : (editing?.instances ?? []).filter((i) => !!tabGroup && tabGroup.records.some((r) => r.id === deviceOf(i)));
  const onDevice = (i: ProviderInstance) => devices.some((d) => d.id === deviceOf(i));
  const orphans = readOnly || !editing ? [] : editing.instances.filter((i) => !onDevice(i));
  const detailInst = readOnly || !editing ? undefined : sub ? editing.instances.find((i) => i.id === sub) : (listed[0] ?? orphans[0]);
  // the right half exists when there is an AI to show there (or the address names one that is gone)
  const twoPane = !!detailInst || !!sub;
  const installedHere = !readOnly && tabDevice?.report ? tabDevice.report.drivers.filter((d) => d.installed && runsOn(d.driver) && !listed.some((i) => i.driver === d.driver)) : [];
  // this computer is the owner's own (an own-computer install): its sign-in and install run here, through the local routes
  const localHere = !!localAi?.local;

  const reportOf = (i: ProviderInstance) => devices.find((d) => d.id === deviceOf(i))?.report ?? null;
  const statusOf = (i: ProviderInstance): ProviderStatus => {
    if (!readOnly && !onDevice(i)) return { tone: "attention", text: "Needs a computer" };
    // while a test runs the status stays what it was: the detail's title says "Testing…" and its help lines stay put
    return providerStatus({
      enabled: i.enabled,
      runs: runsOn(i.driver),
      online: devices.find((d) => d.id === deviceOf(i))?.online ?? true,
      report: !!reportOf(i),
      found: reportOf(i)?.drivers.find((d) => d.driver === i.driver),
      reportAt: reportOf(i)?.at,
      check: view.checks[`${scope}:${i.id}`],
    });
  };
  if (saves.current === 0) editingRef.current = editing;

  // Saves the whole set and shows the change at once. Throws a sentence when it can't save; reverts first.
  const saveSet = async (next: ProviderSettings) => {
    editingRef.current = next;
    setPending(toOwn ? { ...view, own: next } : view.workspace ? { ...view, workspace: { ...view.workspace, settings: next } } : view);
    saves.current++;
    try {
      if (!toOwn) {
        const saved = await saveWorkspace(next);
        setView((v) => (v && v.workspace ? { ...v, workspace: { ...v.workspace, settings: saved } } : v));
      } else {
        setView(await saveOwn(next));
      }
    } finally {
      // the last save to end drops the override: the saved copy then holds what the server kept (or, after a failure, what it had)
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
    void save(next);
  };
  patchLatest.current = patch;

  const refreshModels = async (inst: ProviderInstance) => {
    const key = `${scope}:${inst.id}`;
    setRefreshingModels(key);
    try {
      const res = await refreshProviderModels(scope, inst.id);
      setView((v) =>
        v
          ? {
              ...v,
              models: { ...v.models, [key]: res.models },
              modelInfo: { ...(v.modelInfo ?? {}), [key]: res.modelInfo },
            }
          : v,
      );
      if (res.requestedRemote) {
        // Remote Mac wakes up to re-probe and post a fresh report; re-read shortly after.
        window.setTimeout(() => void refreshProviders().catch(() => {}), 2500);
      }
    } catch (e) {
      saveFailed(msg(e));
    } finally {
      setRefreshingModels(null);
    }
  };

  const remove = (inst: ProviderInstance) => {
    const base = editingRef.current;
    if (!base) return;
    navigate("/settings/providers");
    void save(removeInstanceFrom(base, inst.id));
  };

  const runCheck = (inst: ProviderInstance) => testOne(scope, inst.id);

  // The Mac app's bridge (TitleBar.swift, handler "signIn") opens the CLI's sign-in (Terminal, or the browser for Muse Code), then the page re-reads.
  const signIn = (inst: ProviderInstance) => {
    if (signInBusy === inst.driver) return;
    (window as unknown as { webkit?: { messageHandlers?: { signIn?: { postMessage: (m: unknown) => void } } } }).webkit?.messageHandlers?.signIn?.postMessage({
      driver: inst.driver,
      home: inst.home ?? "",
    });
    setSigningIn(inst.driver);
    setSignInBusy(inst.driver);
  };
  const canSignIn = (inst: ProviderInstance) => !!thisMacDevice() && deviceOf(inst) === thisMacDevice() && SIGN_IN_DRIVERS.includes(inst.driver);
  // on an own-computer install the app signs in and installs the tool itself (the local routes)
  const signInHere = (inst: ProviderInstance) => {
    if (signInBusy === inst.driver) return;
    setSigningIn(inst.driver);
    setSignInBusy(inst.driver);
    void localSignIn(inst.driver as CliId | "antigravity", inst.home).then(
      (r) => {
        if (!r.ok) {
          setSigningIn((cur) => (cur === inst.driver ? null : cur));
          setSignInBusy((cur) => (cur === inst.driver ? null : cur));
          saveFailed(r.message ?? "Could not start the sign-in.");
        }
      },
      (e) => {
        setSigningIn((cur) => (cur === inst.driver ? null : cur));
        setSignInBusy((cur) => (cur === inst.driver ? null : cur));
        saveFailed(msg(e));
      },
    );
  };
  // The app installs an AI where it can: on an own-computer install through its local routes, else through the Mac app
  // when the AI is on this Mac. Anywhere else the detail says how.
  const canInstall = (driver: Driver, device: string | undefined) => isLocalCli(driver) && (localHere || (macInstall && !!device && device === thisMacDevice()));
  /** Runs one install (keyed by driver); deduplicates concurrent clicks and awaits fresh report before clearing busy state. */
  const runInstall = (driver: Driver): Promise<true | string> => {
    const inflight = installingRef.current.get(driver);
    if (inflight) return inflight;
    const id = driver as CliId | "antigravity";
    const task = (async (): Promise<true | string> => {
      setInstalls((s) => ({ ...s, [driver]: null }));
      // Antigravity downloads about 100 MB from Google: poll progress so download %, unpacking, and verification stay live
      const progress = localHere ? localInstallProgress : aiInstallProgressOnMac;
      const poll =
        driver === "antigravity"
          ? window.setInterval(() => void progress().then((p) => setInstalls((s) => (driver in s ? { ...s, [driver]: p } : s)), () => {}), 500)
          : 0;
      try {
        const result = localHere
          ? await localInstall(id).then((r) => r.ok || (r.message ?? "Could not install it."))
          : await installAiOnMac(id);
        await Promise.all([refreshProviders().catch(() => {}), ...(localHere ? [refreshLocal().catch(() => {})] : [])]);
        return result;
      } catch (e) {
        await Promise.all([refreshProviders().catch(() => {}), ...(localHere ? [refreshLocal().catch(() => {})] : [])]);
        return msg(e);
      } finally {
        window.clearInterval(poll);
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
    <Button size="sm" variant="outline" disabled={inst.driver in installs} onClick={() => void installHere(inst)}>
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
    if (base?.instances.some((i) => i.device === deviceId && i.driver === inst.driver && (i.home ?? "") === home)) return;
    const taken = (base?.instances ?? []).map((i) => i.id);
    const id = taken.includes(inst.id) ? instanceId(inst.driver, home, taken) : inst.id;
    await saveSet(addInstanceTo(base, { ...inst, id, device: deviceId }));
  };
  addLatest.current = addAi;

  const openAdd = (driver?: Driver) => {
    if (!tabDevice) navigate("/settings/devices?add=1");
    else setAdding({ driver });
  };

  // What the row's one action is: sign in, install, or test. Only what the app can do here; otherwise the detail says how.
  const detailOpen = (inst: ProviderInstance) => `/settings/providers/${encodeURIComponent(inst.id)}`;
  const actionOf = (inst: ProviderInstance, st: ProviderStatus): ReactNode => {
    if (st.action === "sign-in") {
      const busy = signInBusy === inst.driver;
      if (localHere && isLocalCli(inst.driver)) {
        return (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => signInHere(inst)}>
            {busy ? "Signing in…" : "Sign in"}
          </Button>
        );
      }
      if (canSignIn(inst)) {
        return (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => signIn(inst)}>
            {busy ? "Signing in…" : "Sign in"}
          </Button>
        );
      }
      return undefined; // the detail beside the list says how
    }
    if (st.action === "install") return canInstall(inst.driver, deviceOf(inst)) ? installButton(inst) : undefined; // else the detail says how
    if (st.action === "test") return <Button size="sm" variant="outline" disabled={checking !== null} onClick={() => void runCheck(inst)}>Test</Button>;
    return undefined;
  };

  // ---- a member: what they use, read-only (their own set is the only one they edit) ----
  if (readOnly) {
    const team = view.teamAi;
    return (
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

  const nameOf = (id: string) => DRIVERS.find((d) => d.id === id)?.label ?? id;

  return (
    <>
      {groups.length > 1 && (
        <Tabs value={tabDevice?.id ?? ""} onValueChange={(v) => { setTab(v); if (sub) navigate("/settings/providers"); }} className="mb-8">
          <TabsList className="h-auto max-w-full flex-wrap justify-start">
            {groups.map(({ primary: d }) => (
              <TabsTrigger key={d.id} value={d.id} className="gap-1.5">
                {!d.online && <StatusDot tone="attention" />}
                <span className="max-w-64 truncate">{d.name}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      )}

      {/* one panel: the list on the left, the chosen provider's settings on the right (below `lg`, one or the other) */}
      <Section
        id="add-provider"
        title={title}
        action={
          <Button size="xs" variant="ghost" onClick={() => openAdd()}>
            <Plus className="size-3" /> Add provider
          </Button>
        }
      >
        <div className={cn("overflow-hidden rounded-xl border border-border/60 bg-card/40 text-foreground", twoPane && "lg:grid lg:grid-cols-[20rem_minmax(0,1fr)]")}>
          <div className={cn("min-w-0 [&>*+*]:border-t [&>*+*]:border-border/50", twoPane && "lg:border-r lg:border-border/50", sub && "hidden lg:block")}>
            {[...listed, ...orphans].map((inst) => (
              <ProviderInstanceCard
                key={inst.id}
                inst={inst}
                status={statusOf(inst)}
                version={shortVersion(reportOf(inst)?.drivers.find((d) => d.driver === inst.driver)?.version)}
                selected={detailInst?.id === inst.id}
                href={detailOpen(inst)}
                action={actionOf(inst, statusOf(inst))}
                onToggle={onDevice(inst) ? (on) => patch(inst, { enabled: on }) : undefined}
              />
            ))}
            {/* the tools this computer has that are not added yet: Add is their one action */}
            {installedHere.map((d) => (
              <ListRow
                key={`installed-${d.driver}`}
                className={PROVIDER_ROW}
                icon={<DriverMark driver={d.driver} />}
                title={
                  <>
                    {nameOf(d.driver)}
                    {d.version && <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">v{shortVersion(d.version)}</span>}
                  </>
                }
                // the same empty status line as an added provider's row, so every name in the list sits at one height
                status={<span className="block min-h-4" />}
                actions={
                  <Button size="sm" variant="outline" onClick={() => openAdd(d.driver)} aria-label={`Add ${nameOf(d.driver)}`}>
                    Add
                  </Button>
                }
              />
            ))}
            {listed.length + orphans.length + installedHere.length === 0 && <EmptyRow title="No AI provider" />}
          </div>

          {twoPane && (
            <div className={cn("min-w-0", !sub && "hidden lg:block")}>
              {detailInst && editing ? (
                <ProviderDetail
                  inst={detailInst}
                  status={statusOf(detailInst)}
                  check={view.checks[`${scope}:${detailInst.id}`]}
                  checking={checking === `${scope}:${detailInst.id}`}
                  canTest={(devices.find((d) => d.id === deviceOf(detailInst))?.online ?? true) && checking === null}
                  models={modelsOf(view, detailInst)}
                  modelInfo={modelInfoOf(view, detailInst)}
                  selection={effectiveSelection(editing, detailInst, modelsOf(view, detailInst))}
                  isDefault={editing.default.instance === detailInst.id}
                  computers={!onDevice(detailInst) ? devices.map((d) => ({ id: d.id, name: d.name })) : undefined}
                  computerNote={!onDevice(detailInst) && deviceOf(detailInst) ? "Computer removed" : undefined}
                  backTo="/settings/providers"
                  onChange={(p) => patch(detailInst, p)}
                  onTest={() => void runCheck(detailInst)}
                  onRefreshModels={() => void refreshModels(detailInst)}
                  refreshingModels={refreshingModels === `${scope}:${detailInst.id}`}
                  onSignIn={statusOf(detailInst).action === "sign-in" && localHere && isLocalCli(detailInst.driver) ? () => signInHere(detailInst) : statusOf(detailInst).action === "sign-in" && canSignIn(detailInst) ? () => signIn(detailInst) : undefined}
                  signingIn={signInBusy === detailInst.driver}
                  install={statusOf(detailInst).action === "install" && canInstall(detailInst.driver, deviceOf(detailInst)) ? installButton(detailInst) : undefined}
                  onMove={onDevice(detailInst) ? undefined : (id) => patch(detailInst, { device: id })}
                  onRemove={() => remove(detailInst)}
                  onDeleteProgram={localHere && detailInst.driver === "antigravity" && reportOf(detailInst)?.drivers.find((d) => d.driver === "antigravity")?.installed ? () => void deleteProgram() : undefined}
                />
              ) : (
                <>
                  <EmptyRow title="Provider not found" />
                  <div className="px-3 pb-3 sm:px-4">
                    <Button asChild size="sm" variant="outline">
                      <Link to="/settings/providers">Back</Link>
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
        <LocalModelRow />
      </Section>

      {view.teamAi && (
        <div className={cn("mt-8", sub && "hidden lg:block")}>
          <Card>
            <TeamBudgetRow team={view.teamAi} description="Used when no AI provider can run." />
          </Card>
        </div>
      )}

      {shown && shown.instances.length > 0 && (
        <div className={cn("mt-8", sub && "hidden lg:block")}>
          <Section id="tool-ai" title="AI by job">
            <Card>
              <PickRow
                id="default-ai"
                title="Default"
                sel={shown.default}
                set={shown}
                disabled={!editing}
                listModels={(i) => modelsOf(view, i)}
                listModelInfo={(i) => modelInfoOf(view, i)}
                checkOf={(i) => view.checks[`${scope}:${i.id}`]}
                deviceNameOf={(i) => devices.find((d) => d.id === i.device)?.name}
                onChange={(v) => v && editing && void save({ ...editing, default: v })}
              />
              {JOBS.map((j) => (
                <PickRow
                  key={j.id}
                  title={j.label}
                  recommend={j.recommend}
                  sel={shown.jobs[j.id]}
                  fallback={shown.default}
                  set={shown}
                  ownKey={
                    // once they added their own key, and never Content Workshop, which has no API-key path
                    editing && ownAnthropicKey && j.id !== "workshop"
                      ? { on: toOwn && !!editing.keyJobs?.includes(j.id), pick: () => void saveMine({ ...editing, keyJobs: [...(editing.keyJobs ?? []).filter((k) => k !== j.id), j.id] }) }
                      : undefined
                  }
                  disabled={!editing}
                  listModels={(i) => modelsOf(view, i)}
                  listModelInfo={(i) => modelInfoOf(view, i)}
                  checkOf={(i) => view.checks[`${scope}:${i.id}`]}
                  deviceNameOf={(i) => devices.find((d) => d.id === i.device)?.name}
                  onChange={(v) => {
                    if (!editing) return;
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

      <div className={cn("mt-8", sub && "hidden lg:block")}>
        <Section
          id="usage-page"
          title="Usage"
          action={
            <Button size="xs" variant="ghost" asChild>
              <Link to="/usage">
                Open <ArrowUpRight className="size-3" />
              </Link>
            </Button>
          }
        >
          <Card>
            <YourPlan />
          </Card>
        </Section>
      </div>

      {adding && tabDevice && (
        <AddProviderDialog
          deviceName={tabDevice.name}
          report={tabDevice.report ?? null}
          instances={(editing?.instances ?? []).filter((i) => i.device === tabDevice.id)}
          initialDriver={adding.driver}
          onClose={() => setAdding(null)}
          onAdd={(inst) => addLatest.current(tabDevice.id, inst)}
          onBackgroundError={saveFailed}
          // the tab is this Mac when one of its records is (a Mac paired twice is one tab)
          canInstall={(d) => canInstall(d, tabGroup?.records.some((r) => r.id === thisMacDevice()) ? thisMacDevice() : tabDevice.id)}
          onInstall={(d) => runInstall(d)}
          installing={(d) => installLabel(d)}
        />
      )}
    </>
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
  disabled,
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
  disabled?: boolean;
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
          disabled={disabled}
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
