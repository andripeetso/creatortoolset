import { SettingsDialog, SettingsDialogContent } from "./kit-dialog";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { Laptop, Monitor, Plus } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { promptDialog } from "@/lib/dialogs";
import { removeDevice, renameDevice, thisMacDevice, useProviders } from "@/lib/providers";
import { devicesSectionsFor } from "@/lib/plugin";
import { webPlugins } from "@/plugins.gen";
import { ConnectionsCard } from "./ConnectionsCard";
import { PhonesSection } from "./SignedInClients";
import { Button } from "@/components/ui/button";
import { DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Switch } from "@/components/ui/switch";
import { Card, EmptyRow, ErrorRow, ListRow, LoadingRow, markSave, Row, RowMenu, Section, SettingsSelect, Status } from "./ui";
import { linuxCommand, linuxWork, workDetails, type LinuxWork } from "./linux-setup";
import { CopyBox } from "./copy-box";
import { fmtAgo } from "./helpers";
import { groupComputers, kindOf, type ComputerGroup, type Listed, type ThisMacNames } from "./computers-group";
import { hasThisMac, SharedDrivesRow, tell, useThisMac, type ThisMacState } from "./ThisMacSection";
import { HelperSetup, readyLine } from "@/components/setup/HelperStep";
import { useCachedLoad } from "@/lib/local-cache";
import { call } from "./StorageRows";
import { unreachedShares, type StorageView } from "@contracts/storage";
import type { Balance, Device, DeviceWaits } from "@contracts/providers";
import { listLibraries } from "@/lib/library";
import type { LibrarySummary } from "@contracts/library";

const STORAGE_ALL = "/api/devices/storage?all=1";
const DEVICES = "/api/devices";
import { OFF_LINE, useLoadBalancing } from "./ServerWorkSection";

/** The Mac's hardware, as the subtitle's tail for an admin: "Apple M2 Max · 12 cores · 32 GB". */
const hardware = (d: Listed): string | null => {
  const m = d.report?.machine;
  if (!m) return null;
  return [m.cpu?.replace(/\((R|TM)\)|\bProcessor\b/g, "").replace(/\s+/g, " ").trim(), `${m.cpus} cores`, `${Math.round(m.memGb)} GB`].filter(Boolean).join(" · ");
};

/**
 * Settings → Computers, three sections and each thing once. Computers: one row per computer (a Mac that registered twice
 * is listed once) with its load preference and its `…` menu, then the Load balancing switch; the plug-ins' "computers"
 * cards sit under it without a heading. This Mac (Mac app only): its own switches and its connections (the server on
 * this Mac only); the folders it may read are Settings → Folders. Phones and browsers: pairing links and the other sign-ins. The computers offline a
 * day or more with no AI on them are a section of their own. `?add=1` opens the add-computer dialog, `?phone=1` Create link
 * (other pages link there).
 */
export function ComputersSection() {
  const me = useAuth((s) => s.me);
  // the server on this Mac, in its Mac app: its own connections card. Any other server's addresses are not this computer's
  const thisMac = useAuth((s) => s.kind === "mac");
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState(false);
  const [phoning, setPhoning] = useState(false);
  const { data: view, error, refresh } = useProviders();
  const inMac = hasThisMac();
  const bridge = useThisMac(inMac);

  const load = useCallback(() => void refresh().catch(() => {}), [refresh]);

  // `?add=1` and `?phone=1` open their dialog once, then the parameters go
  useEffect(() => {
    const add = params.get("add") === "1";
    const phone = params.get("phone") === "1";
    if (!add && !phone) return;
    if (add) setAdding(true);
    if (phone) setPhoning(true);
    setParams((p) => {
      const next = new URLSearchParams(p);
      next.delete("add");
      next.delete("phone");
      return next;
    }, { replace: true });
  }, [params, setParams]);

  const addButton = (
    <span data-settings-row="add-computer">
      <Button size="xs" variant="ghost" onClick={() => setAdding(true)}>
        <Plus className="size-3" /> Add computer
      </Button>
    </span>
  );
  const balancing = useLoadBalancing();
  const phones = (
    <>
      {inMac && (
        <Section id="connections" title="This Mac">
          <Card>
            <ThisMacSwitch bridge={bridge} />
            {thisMac && <ConnectionsCard mac={bridge} />}
          </Card>
        </Section>
      )}
      <PhonesSection create={phoning} onCreateChange={setPhoning} />
    </>
  );

  if (error && !view) {
    return (
      <>
        <Section id="computers" title="Computers" action={addButton}>
          <Card>
            <ErrorRow title="Could not load computers" detail={error} retry={load} />
          </Card>
        </Section>
        {phones}
      </>
    );
  }
  if (!view || !me) {
    return (
      <>
        <Section id="computers" title="Computers" action={addButton}>
          <Card>
            <LoadingRow />
          </Card>
        </Section>
        {phones}
      </>
    );
  }

  const computers = view.devices.filter((d) => d.owner === me.username || (me.role === "admin" && d.owner === "workspace"));
  // this Mac's names come from the Mac app's bridge; an older app sends none, so nothing merges by name then
  const names: ThisMacNames = inMac ? { computer: bridge?.computer, host: bridge?.host, device: bridge?.device || thisMacDevice() } : {};
  const withAi = new Set([...(view.own?.instances ?? []), ...(view.workspace?.settings.instances ?? [])].map((i) => i.device));
  const groups = groupComputers(computers, me.username, names, (id) => withAi.has(id));
  // one computer's records that take work, the one that speaks for it first: its menu shows that one's value, saves all
  const workIds = (g: ComputerGroup) => [g.primary, ...g.records.filter((r) => r !== g.primary)].filter((r) => r.owner === me.username && r.work).map((r) => r.id);
  const listed = groups.filter((g) => !g.old);
  const old = groups.filter((g) => g.old);

  return (
    <>
      <Section id="computers" title="Computers" action={addButton}>
        <Card>
          {listed.length === 0 && <EmptyRow title="No computers" />}
          {listed.map((g) => (
            <ComputerRow
              key={g.primary.id}
              group={g}
              admin={me.role === "admin"}
              bridge={g.mine ? bridge : null}
              preference={balancing.preference(workIds(g), g.primary.name)}
              off={balancing.off(workIds(g))}
              onChanged={load}
            />
          ))}
          {balancing.rows}
        </Card>
        {/* the plug-ins' cards sit under the list, with no heading of their own */}
        {devicesSectionsFor(me, webPlugins, "computers").map((s) => (
          <div key={s.id} className="pt-5 empty:hidden">{s.body}</div>
        ))}
      </Section>

      {phones}

      {old.length > 0 && (
        <Section title="Offline computers">
          <Card>
            {old.map((g) => (
              <OfflineRow key={g.primary.id} group={g} preference={balancing.preference(workIds(g), g.primary.name)} onChanged={load} />
            ))}
          </Card>
        </Section>
      )}

      <AddComputerDialog open={adding} onOpenChange={setAdding} macApp={inMac} version={bridge?.version} computers={computers} />
    </>
  );
}

function ComputerRow({ group, admin, bridge, preference, off, onChanged }: {
  group: ComputerGroup; admin: boolean; bridge: ThisMacState | null; preference: ReactNode; off: boolean; onChanged: () => void;
}) {
  const { primary, records, mine } = group;
  const Icon = primary.report?.machine?.os === "mac" || !primary.report?.machine ? Laptop : Monitor;
  const online = records.some((r) => r.online);
  const lastSeen = Math.max(0, ...records.map((r) => r.lastSeen ?? 0));
  const worker = records.find((r) => r.owner === "workspace");
  // this Mac with its AI switched off is not offline: that is its choice
  const offline = !online && (!mine || !!bridge?.aiOn);
  const hw = admin ? hardware(primary) : null;
  // what it is, then its state, then the hardware (shown from `sm` up): name → what it is → state
  const kind = mine ? (worker ? kindOf(worker) : null) : kindOf(primary);
  const [setUp, setSetUp] = useState(false);
  // its last test for helping with heavy work: a folder it could not read or a failed encode needs fixing; fine is quiet
  const check = primary.check;
  const failedRead = check?.folders.find((f) => !f.ok);
  // a computer that takes work and lacks a share one of the account's folders is on: Set up shows how to connect it,
  // and the line goes by itself once its next report has the share
  const { data: storage } = useCachedLoad<StorageView>(STORAGE_ALL, () => call<StorageView>(STORAGE_ALL), { topic: "devices", own: true });
  const unreached = primary.work && storage ? unreachedShares(storage.folders, primary.id) : [];
  // the library work it holds up (api/work/waits.ts): work it has not taken (red), or that it must be added again
  const { data: listed } = useCachedLoad<(Device & { waits?: DeviceWaits })[]>(DEVICES, () => call(DEVICES), { topic: ["devices", "library"], own: true });
  const held = records.map((r) => listed?.find((d) => d.id === r.id)?.waits).filter((w): w is DeviceWaits => !!w);
  const waits = held.find((w) => w.tone === "stuck") ?? held[0];
  const state = waits ? (
    <Status tone={waits.tone === "stuck" ? "broken" : "attention"}>{waits.line}</Status>
  ) : offline ? (
    <Status tone="attention">{`Offline${lastSeen ? ` · last seen ${fmtAgo(lastSeen)}` : ""}`}</Status>
  ) : check && !readyLine(primary, check) ? (
    <Status tone="attention">{failedRead ? `Can't read ${failedRead.name}` : "Test failed"}</Status>
  ) : unreached.length ? (
    <button type="button" className="underline-offset-2 hover:underline" onClick={() => setSetUp(true)}>
      <Status tone="attention">{`Doesn't reach ${unreached.join(", ")}`}</Status>
    </button>
  ) : null;
  const subtitle = (
    <>
      {[mine ? "This Mac" : null, kind, off ? OFF_LINE : null, state, hw ? <span className="hidden sm:inline">{hw}</span> : null].filter(Boolean).map((part, i) => (
        <span key={i}>
          {i > 0 && " · "}
          {part}
        </span>
      ))}
    </>
  );
  // this Mac is titled with its own name and says "This Mac" first in its line (a long title would cut off)
  const title = (mine && bridge?.computer) || primary.name;

  const rename = async () => {
    const name = (await promptDialog({ title: "Rename computer", value: primary.name, ok: "Rename" }))?.trim();
    if (!name || name === primary.name) return;
    await Promise.all(records.map((r) => renameDevice(r.id, name)));
    onChanged();
  };
  const remove = async () => {
    // this Mac's own record goes through the app (it stops and removes itself); the others are removed here
    const self = mine ? thisMacDevice() : undefined;
    if (mine) tell("forget");
    for (const r of records) if (r.id !== self) await removeDevice(r.id);
    setTimeout(onChanged, mine ? 1200 : 0);
  };

  return (
    <>
      <ListRow
        icon={<Icon className="size-4" />}
        title={title}
        subtitle={subtitle}
        actions={
          <span className="flex items-center gap-2">
            {preference}
            <RowMenu
              label={`${primary.name} actions`}
              items={[
                { label: "Set up", onSelect: () => setSetUp(true) },
                { label: "Rename", onSelect: rename },
                {
                  label: "Remove",
                  destructive: true,
                  confirm: {
                    title: `Remove ${primary.name}?`,
                    body: "The AI providers on it are removed too.",
                    ok: "Remove",
                  },
                  onSelect: remove,
                },
              ]}
            />
          </span>
        }
      />
      {setUp && <HelperDialog device={primary.id} name={primary.name} onClose={() => setSetUp(false)} />}
    </>
  );
}

/**
 * This Mac's own switches, the first rows of the This Mac section: Take work from this server adds this Mac to the
 * account, and then it takes this server's jobs; Shared drives.
 */
function ThisMacSwitch({ bridge }: { bridge: ThisMacState | null }) {
  return (
    <>
      <Row
        id="use-this-mac"
        title="Take work from this server"
        description="This Mac runs this server's jobs for your account while Creator Toolset is open: AI requests, editor steps and media library work."
        status={bridge?.lastError ? <Status tone="broken">{bridge.lastError}</Status> : undefined}
        control={
          <Switch checked={!!bridge?.aiOn} disabled={!bridge} aria-label="Take work from this server" onCheckedChange={(on) => void markSave(tell(on ? "ai:on" : "ai:off"))} />
        }
      />
      <SharedDrivesRow bridge={bridge} />
    </>
  );
}

/** A computer of this account that has been offline a day or more and has no AI on it: when it was last seen; Remove in its menu. */
function OfflineRow({ group, preference, onChanged }: { group: ComputerGroup; preference: ReactNode; onChanged: () => void }) {
  const { primary, records } = group;
  const lastSeen = Math.max(0, ...records.map((r) => r.lastSeen ?? 0));
  const remove = async () => {
    for (const r of records) await removeDevice(r.id);
    onChanged();
  };
  return (
    <ListRow
      icon={<Laptop className="size-4" />}
      title={primary.name}
      subtitle={lastSeen ? `Last seen ${fmtAgo(lastSeen)}` : undefined}
      actions={
        <span className="flex items-center gap-2">
          {preference}
          <RowMenu
            label={`${primary.name} actions`}
            items={[
              {
                label: "Remove",
                destructive: true,
                confirm: { title: `Remove ${primary.name}?`, ok: "Remove" },
                onSelect: remove,
              },
            ]}
          />
        </span>
      }
    />
  );
}

/** A computer's Help screen (setup/HelperStep.tsx) in a dialog: its row's Set up. */
function HelperDialog({ device, name, onClose }: { device: string; name: string; onClose: () => void }) {
  return (
    <SettingsDialog open onOpenChange={(o) => !o && onClose()}>
      <SettingsDialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl" aria-describedby={undefined} onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Set up {name}</DialogTitle>
        </DialogHeader>
        <HelperSetup device={device} />
        <LibraryWork device={device} />
      </SettingsDialogContent>
    </SettingsDialog>
  );
}

/**
 * Which Media Library work a computer takes (Settings → Computers, Set up): every library unless narrowed to some, and
 * whether it may download an original to make a proxy (until set: no on Linux or Windows, else yes). Only for a computer
 * whose worker takes library work.
 */
function LibraryWork({ device }: { device: string }) {
  const { data: view } = useProviders();
  const [balance, setBalance] = useState<Balance | null>(null);
  const [libraries, setLibraries] = useState<LibrarySummary[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    void call<Balance>("/api/devices/balance").then(setBalance, (e: Error) => setProblem(e.message));
    void listLibraries().then((l) => setLibraries(l.filter((x) => !x.readOnly)), () => {});
  }, []);
  const d = view?.devices.find((x) => x.id === device);
  if (!d?.work?.library || !balance) return null;
  const only = balance.libraries?.[device];
  const originals = balance.originals?.[device] ?? !["linux", "windows"].includes(d.report?.machine?.os ?? "");
  const save = (body: Partial<Record<"libraries" | "originals", unknown>>) =>
    markSave(call<Balance>("/api/devices/balance", "PUT", body)).then(setBalance, (e: Error) => setProblem(e.message));
  const pick = (id: string, on: boolean) => {
    const next = new Set(only ?? libraries.map((l) => l.id));
    if (on) next.add(id);
    else next.delete(id);
    void save({ libraries: { [device]: [...next] } });
  };
  return (
    <Card>
      <Row
        title="All libraries"
        description="Media Library work: proxies, waveforms, frame strips, fingerprints and transcripts"
        status={problem ? <Status tone="broken">{problem}</Status> : undefined}
        control={<Switch checked={!only} aria-label="Media Library work for all libraries" onCheckedChange={(v) => void save({ libraries: { [device]: v ? null : libraries.map((l) => l.id) } })} />}
      />
      {only &&
        libraries.map((l) => (
          <Row key={l.id} title={l.name} control={<Switch checked={only.includes(l.id)} aria-label={`Media Library work for ${l.name}`} onCheckedChange={(v) => pick(l.id, v)} />} />
        ))}
      <Row
        title="Download originals"
        description="Makes the proxy of a phone or browser upload from its original"
        control={<Switch checked={originals} aria-label="Download originals" onCheckedChange={(v) => void save({ originals: { [device]: v } })} />}
      />
    </Card>
  );
}

function AddComputerDialog({ open, onOpenChange, macApp, version, computers }: { open: boolean; onOpenChange: (o: boolean) => void; macApp: boolean; version?: string; computers: Listed[] }) {
  const navigate = useNavigate();
  // the computers there when it opened: one added after is the new one, and its Help screen follows here
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    known.current = open ? new Set(computers.map((c) => c.id)) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the list at the moment it opens
  }, [open]);
  const fresh = open && known.current ? computers.find((c) => !known.current!.has(c.id)) : undefined;
  if (fresh) {
    return (
      <SettingsDialog open={open} onOpenChange={onOpenChange}>
        <SettingsDialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl" aria-describedby={undefined} onOpenAutoFocus={(e) => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>Set up {fresh.name}</DialogTitle>
          </DialogHeader>
          <HelperSetup device={fresh.id} />
          <LibraryWork device={fresh.id} />
        </SettingsDialogContent>
      </SettingsDialog>
    );
  }
  return (
    <SettingsDialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md" aria-describedby={undefined} onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Add computer</DialogTitle>
        </DialogHeader>
        <Tabs defaultValue="mac">
          <TabsList>
            <TabsTrigger value="mac">Mac</TabsTrigger>
            <TabsTrigger value="linux">Linux</TabsTrigger>
          </TabsList>
          <TabsContent value="mac" className="space-y-3 pt-2">
            <ol className="list-decimal space-y-2 pl-5 text-sm text-foreground">
              <li>Install the Creator Toolset Mac app on the Mac.</li>
              <li>Open it and sign in with this account.</li>
              <li>Turn on “Take work from this server” on this Mac.</li>
            </ol>
            {macApp && (
              <Card>
                <Row
                  title="Existing server"
                  control={
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onOpenChange(false);
                        navigate("/settings/servers?add=1");
                      }}
                    >
                      Add server
                    </Button>
                  }
                />
              </Card>
            )}
          </TabsContent>
          <TabsContent value="linux" className="pt-2">
            <LinuxSteps version={version} />
          </TabsContent>
        </Tabs>
        <p className="text-xs text-muted-foreground">Setup continues here once the computer is added.</p>
      </SettingsDialogContent>
    </SettingsDialog>
  );
}

type LinuxCode = { code: string; url: string | null; expiresAt: number };

/** A one-time code for either Linux service. Renew it while the user prepares the computer. */
function LinuxSteps({ version }: { version?: string }) {
  const [work, setWork] = useState<LinuxWork>("speech");
  const [code, setCode] = useState<LinuxCode | null | undefined>(undefined); // undefined: making one; null: couldn't
  const mint = useCallback(() => {
    setCode(undefined);
    void fetch("/api/devices/code", { method: "POST" })
      .then((r) => (r.ok ? (r.json() as Promise<LinuxCode>) : null))
      .catch(() => null)
      .then(setCode);
  }, []);
  useEffect(mint, [mint]);
  useEffect(() => {
    if (!code) return;
    const t = window.setTimeout(mint, Math.max(0, code.expiresAt - Date.now()));
    return () => window.clearTimeout(t);
  }, [code, mint]);

  if (code === undefined) return <Card><LoadingRow title="Creating a code…" /></Card>;
  if (code === null) return <Card><ErrorRow title="Could not create a code" detail="Check the connection, then try again." retry={mint} /></Card>;
  // "Network access" is the switch's name in the Mac app
  if (!code.url) return <Status tone="attention">Needs Network access, in the Creator Toolset Mac app</Status>;
  const server = new URL(code.url);
  if (server.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(server.hostname)) {
    return <Status tone="attention">Linux setup needs an HTTPS address. Open this server over HTTPS to add a computer.</Status>;
  }
  return (
    <div className="space-y-3 text-sm">
      <Card>
        <Row title="Work" control={<SettingsSelect label="Work" value={work} onValueChange={(v) => setWork(v as LinuxWork)} options={linuxWork} />} />
      </Card>
      <p>{workDetails[work]}</p>
      {work === "speech" ? (
        <p>Run this on the Linux computer as the user who will run the service.</p>
      ) : (
        <>
          <p>
            On Linux with Node 22, pnpm 10, FFmpeg and systemd, open{" "}
            <a className="underline" href="https://creatortoolset.com/api/landing/github" target="_blank" rel="noreferrer">Creator Toolset</a>
            {" "}and download the source under Releases{version ? " for v" + version + " to match this Mac" : ""}.
            Build once in the extracted folder.
          </p>
          <CopyBox text="pnpm install --frozen-lockfile && pnpm --filter @creator-toolset/captions build" />
          <p>Then run this in the same folder.</p>
        </>
      )}
      <CopyBox key={work + code.code} text={linuxCommand(code.url, code.code, work)} />
      <p className="text-xs text-muted-foreground">The code {code.code} works once, for 10 minutes.</p>
    </div>
  );
}
