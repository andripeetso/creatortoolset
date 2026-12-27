import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/lib/auth";
import { cachedUsage, clearAccountCache, whenCacheReady } from "@/lib/local-cache";
import { persistConfirmDeletes, persistStatusBars, storedConfirmDeletes, storedStatusBars } from "@/lib/settings";
import { canRecordScreen } from "@/lib/mac-record";
import { useNavigate } from "react-router";
import { needsLine } from "@contracts/tools";
import { DEFAULT_MAC_PERMISSIONS, type MacPermissionMode } from "@contracts/work-prefs";
import { hideReminders, setupGaps, useReminders, useSetup, useWorkPrefs } from "@/lib/setup";
import { Card, markSave, Row, Section, saveFailed, SettingsSelect } from "./ui";
import { hasThisMac, tell, useThisMac, type ThisMacState } from "./ThisMacSection";

/** A work pref changed at once, marked in the header; a save the server refused says so. */
const putPref = (p: Parameters<ReturnType<typeof useWorkPrefs.getState>["put"]>[0]) =>
  void markSave(
    useWorkPrefs
      .getState()
      .put(p)
      .then((ok) => {
        if (!ok) throw new Error("Could not save");
      }),
  ).catch((e: Error) => saveFailed(e.message));

const size = (bytes: number) =>
  bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;

/** Settings → General: the switches that have a reader, and this computer's saved lists. */
export function GeneralSection() {
  const desktop = hasThisMac();
  const mac = useThisMac(desktop);
  useEffect(() => void useWorkPrefs.getState().load(), []);
  return (
    <>
      <Working desktop={desktop} />
      {desktop && (
        <Section title="Setup">
          <Card><SetupRows /></Card>
        </Section>
      )}
      <ScreenRecording mac={canRecordScreen() ? mac : null} />
      <ThisComputer version={mac?.version} />
    </>
  );
}

/** The Setup checklist (it opens over Home) and the switch for its reminders, kept in this browser (lib/setup.ts). */
function SetupRows() {
  const navigate = useNavigate();
  const view = useSetup((s) => s.view);
  const { off, until } = useReminders();
  const gaps = view ? setupGaps(view) : [];
  return (
    <>
      <Row
        id="setup-checklist"
        title="Setup checklist"
        description={gaps.length ? needsLine(gaps) : undefined}
        control={
          <Button size="sm" variant="outline" onClick={() => navigate("/?setup=check&alone=1")}>
            Open
          </Button>
        }
      />
      <Row
        id="setup-reminders"
        title="Setup reminders"
        description="Show unfinished setup tasks in chat."
        control={<Switch checked={!off.includes("*") && until <= Date.now()} aria-label="Setup reminders" onCheckedChange={(on) => void markSave(hideReminders(on ? [] : ["*"]))} />}
      />
    </>
  );
}

/** Switches that already have a reader where they are used (lib/settings.ts). Read at mount; they save at once. */
function Working({ desktop }: { desktop: boolean }) {
  const [confirm, setConfirm] = useState(storedConfirmDeletes);
  const [bars, setBars] = useState(storedStatusBars);
  return (
    <Section title={desktop ? "Editing" : "Working"}>
      <Card>
        <Row
          id="confirm-deletes"
          title="Confirm deletes"
          tip={desktop ? "Permanent deletions always require confirmation." : undefined}
          description={desktop ? "Ask before moving items to the trash or deleting comments." : "Moving to the trash and deleting a comment are confirmed; a permanent delete always is."}
          control={
            <Switch
              checked={confirm}
              aria-label="Confirm deletes"
              onCheckedChange={(on) => {
                setConfirm(on);
                void markSave(persistConfirmDeletes(on));
              }}
            />
          }
        />
        <Row
          id="status-colours"
          title="Workshop status colours"
          description={desktop ? "Show a colour bar beside each project in Content Workshop." : undefined}
          control={
            <Switch
              checked={bars}
              aria-label="Workshop status colours"
              onCheckedChange={(on) => {
                setBars(on);
                void markSave(persistStatusBars(on));
              }}
            />
          }
        />
        {!desktop && <><AskFit /><CommandApprovals /></>}
        <TimelineMode />
        {!desktop && <><UsageLimits /><SetupRows /></>}
      </Card>
    </Section>
  );
}

/** In the Mac app, approvals and limits belong to the assistant, across all workspaces. */
export function AssistantSection() {
  useEffect(() => void useWorkPrefs.getState().load(), []);
  return (
    <>
      <Section title="Permissions">
        <Card><CommandApprovals /><AskFit /></Card>
      </Section>
      <Section title="Usage limits">
        <Card><UsageLimits /></Card>
      </Section>
    </>
  );
}

/** The assistant asks when dropped footage doesn't seem to fit the open workspace (work-prefs askFit; its "Don't ask again" turns it off). */
function AskFit() {
  const prefs = useWorkPrefs((s) => s.prefs);
  if (!prefs) return null;
  return (
    <Row
      id="ask-fit"
      title="Footage workspace prompt"
      description={hasThisMac() ? "Ask before adding footage that may belong to another workspace." : "The assistant asks when dropped footage does not fit the open workspace."}
      control={<Switch checked={prefs.askFit !== false} aria-label="Footage workspace prompt" onCheckedChange={(on) => putPref({ askFit: on })} />}
    />
  );
}

const PERMISSION_OPTIONS = [
  { value: "ask", label: "Ask" },
  { value: "auto", label: "Auto" },
  { value: "allow", label: "Allow all" },
] as const;

/** When the assistant asks before running commands or changing files on the computer (work-prefs macPermissions). */
function CommandApprovals() {
  const prefs = useWorkPrefs((s) => s.prefs);
  if (!prefs) return null;
  return (
    <Row
      id="mac-permissions"
      title="Command approvals"
      description={hasThisMac() ? "Choose when to ask before running commands or changing files." : "Controls when the assistant asks before running commands or changing files on the computer."}
      control={
        <SettingsSelect
          label="Command approvals"
          value={prefs.macPermissions ?? DEFAULT_MAC_PERMISSIONS}
          onValueChange={(v) => putPref({ macPermissions: v as MacPermissionMode })}
          options={PERMISSION_OPTIONS}
        />
      }
    />
  );
}

/** Whether AI edits automatically run a second pass to split into full Editor tracks after Review filing (work-prefs timelineMode). */
function TimelineMode() {
  const prefs = useWorkPrefs((s) => s.prefs);
  if (!prefs) return null;
  return (
    <Row
      id="always-materialize"
      title="Always build editable timeline"
      description={hasThisMac() ? "Prepare tracks as soon as an AI edit finishes in Review." : "After an AI edit finishes in Review, automatically run a second pass to split it into full Editor tracks. Off splits only when you click Open in Editor."}
      control={
        <Switch
          checked={prefs.timelineMode === "always_materialize"}
          aria-label="Always build editable timeline"
          onCheckedChange={(on) => putPref({ timelineMode: on ? "always_materialize" : "symbolic_first" })}
        />
      }
    />
  );
}

/** What a chat does when a usage limit stops its reply (work-prefs autoResume, snoozeLimited); each chat's banner changes its own. */
function UsageLimits() {
  const prefs = useWorkPrefs((s) => s.prefs);
  if (!prefs) return null;
  return (
    <>
      <Row
        id="auto-resume-limited"
        title="Resume replies"
        description="Continue the reply when the usage limit resets."
        control={<Switch checked={prefs.autoResume !== false} aria-label="Resume replies" onCheckedChange={(on) => putPref({ autoResume: on })} />}
      />
      <Row
        id="snooze-limited"
        title="Snooze chats"
        description="Move affected chats to Snoozed until the usage limit resets."
        control={<Switch checked={prefs.snoozeLimited === true} aria-label="Snooze chats" onCheckedChange={(on) => putPref({ snoozeLimited: on })} />}
      />
    </>
  );
}

/** The Mac app's recording shortcut (apps/mac RecordShortcut.swift): shown only where the app reports it. */
export function ScreenRecording({ mac }: { mac: ThisMacState | null }) {
  if (typeof mac?.shortcut !== "string") return null;
  return (
    <Section title="Screen Recorder">
      <Card>
        <Row
          id="recording-shortcut"
          title="Recording shortcut"
          status={mac.shortcut || "Not set"}
          control={<Button size="sm" variant="outline" onClick={() => tell("shortcut")}>Change</Button>}
        />
      </Card>
    </Section>
  );
}

/**
 * The saved lists (lib/local-cache.ts): one row with their count and size, read when the page opens and after each
 * change. Clear empties them; a failure is a toast.
 */
export function ThisComputer({ version }: { version?: string }) {
  const me = useAuth((s) => s.me);
  const [usage, setUsage] = useState(() => cachedUsage(me?.username));
  const measure = useCallback(() => setUsage(cachedUsage(useAuth.getState().me?.username)), []);
  useEffect(() => {
    measure();
    let active = true;
    void whenCacheReady()?.then(() => { if (active) measure(); });
    return () => { active = false; };
  }, [measure, me]);

  // no Refresh: the app fills these lists itself after sign-in (App.tsx warmScreens), so a person never needs to
  const clear = () => {
    try {
      clearAccountCache(me?.username);
    } catch {
      saveFailed("Cache not cleared. Try again.");
    }
    measure();
  };

  return (
    <Section title={hasThisMac() ? "About" : "Creator Toolset"}>
      <Card>
        {version && <Row id="app-version" title="Version" status={`Creator Toolset ${version}`} />}
        <Reports />
        <Row
          id="saved-lists"
          title="Cache"
          description={hasThisMac() ? "Saved lists help screens open faster." : "Lists saved on this computer so screens open at once."}
          status={usage.partial ? `At least ${size(usage.bytes)}` : size(usage.bytes)}
          control={
            <Button size="sm" variant="outline" onClick={clear} disabled={usage.items === 0}>
              Clear
            </Button>
          }
        />
      </Card>
    </Section>
  );
}

/**
 * The downloaded app's anonymous usage and crash reports (api/lib/telemetry.ts). Shown only in a build that sends them,
 * to the admin; saves at once.
 */
function Reports() {
  const admin = useAuth((s) => s.me?.role === "admin");
  const [state, setState] = useState<{ available: boolean; on: boolean } | null>(null);
  useEffect(() => {
    if (!admin) return;
    fetch("/api/telemetry")
      .then((r) => (r.ok ? r.json() : null))
      .then(setState)
      .catch(() => {});
  }, [admin]);
  if (!admin || !state?.available) return null;
  const toggle = async (on: boolean) => {
    setState({ ...state, on });
    try {
      const r = await markSave(fetch("/api/telemetry", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on }) }).then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r;
      }));
      setState(await r.json());
    } catch {
      setState({ ...state, on: !on });
      saveFailed("Usage and crash reports not saved. Try again.");
    }
  };
  return (
    <Row
      id="usage-reports"
      title="Usage and crash reports"
      description="Sends page visits, provider setup and updates, crash summaries, restarts and errors under a random ID."
      control={<Switch checked={state.on} aria-label="Usage and crash reports" onCheckedChange={(on) => void toggle(on)} />}
    />
  );
}
