import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDefaultHome, type Device, type MacReport, type Machine, type ProviderSettings } from "../../contracts/providers";
import type { Workspace } from "../../contracts/workspaces";
import { env } from "./env";
import { clearSignInChecks, dropOwnSettings, ownSettings, providerSettings, saveSettings } from "./providers";
import { announce } from "./sync";
import * as workspaces from "./workspaces";
import { announceAdmins, findUser } from "../users";

/**
 * Who may claim work on a paired computer:
 * - "personal" (default): only its owner.
 * - "workspace": its owner plus members of the listed workspaces (`workspaceIds`).
 * - "org": its owner plus anyone sharing a team workspace with its owner (or any non-visitor when owner is "workspace").
 */
export type DeviceScope = "personal" | "workspace" | "org";

export const DEVICE_SCOPES: readonly DeviceScope[] = ["personal", "workspace", "org"];

declare module "../../contracts/providers" {
  interface Device {
    /** Sharing scope for pooled compute & AI routing. Defaults to "personal". */
    scope?: DeviceScope;
    /** Team Workspace.id or Workshop project ids authorized when `scope === "workspace"`. */
    workspaceIds?: string[];
    /** Optional per-device concurrent AI/work slot ceiling (overrides MAC_SLOTS default). */
    maxSlots?: number;
  }
}

/**
 * The Macs that run AI jobs (contracts/providers.ts `Device`), in $DATA_DIR/devices.json. Any account pairs its
 * own Mac in the Creator Toolset Mac app: a `ctd_` token, shown once, kept as sha256 only (like users' apiKeyHash).
 * A provider runs on one of these devices; an instance with no device runs on nothing until one is picked.
 */

/** online = polled or posted within this many ms */
const ONLINE_MS = 40_000;
/** A device of the same name quiet this long has left (pairDevice `left`). */
const LEFT_MS = 24 * 3_600_000;
const TOKEN_RE = /^ctd_[A-Za-z0-9_-]{43}$/;
const WORKSPACE_ID_RE = /^[\w-]{1,100}$/;

/** Default concurrent Mac AI slots when neither per-device `maxSlots` nor env overrides it. */
export const DEFAULT_MAC_SLOTS = 4;

type Stored = Device & { tokenHash?: string };

const FILE = () => path.join(env.dataDir, "devices.json");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let list: Stored[] | null = null;
let saving: Promise<void> = Promise.resolve();
let persistedAt = 0;

const all = (): Stored[] => {
  if (!list) {
    try {
      list = JSON.parse(readFileSync(FILE(), "utf-8")) as Stored[];
    } catch {
      list = [];
    }
  }
  return list;
};

/** Writes the whole list as it is now; writes queue behind each other (one tmp file). */
function persist(): void {
  const json = JSON.stringify(all(), null, 2);
  persistedAt = Date.now();
  saving = saving
    .then(async () => {
      const tmp = `${FILE()}.tmp-${process.pid}`;
      await writeFile(tmp, json);
      await rename(tmp, FILE());
    })
    .catch((e: unknown) => console.warn(`[devices] not saved: ${e instanceof Error ? e.message : e}`));
}

/** Resolves once every queued write has landed (a test waits on it before it removes its data dir). */
export const devicesSaved = (): Promise<void> => saving;

/** The record without its token hash. */
const strip = (d: Stored): Device => {
  const copy: Stored = { ...d };
  delete copy.tokenHash;
  return copy;
};

function find(id: string): Stored | undefined {
  return all().find((d) => d.id === id);
}

/**
 * Tells the accounts that are shown a computer that it changed ("devices"): its owner, and every admin for the team's own
 * computer (owner "workspace" is no account) and for an admin's computer, since each admin's list has those too
 * (api/devices.ts, api/providers.ts).
 */
function tell(owner: string): void {
  const shared = owner === "workspace" || findUser(owner)?.role === "admin";
  if (shared) announceAdmins("devices");
  else announce(owner, "devices");
}

/** The timer per device that tells its owner it went offline, ONLINE_MS after its last call. */
const goingOff = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Any relay call says the Mac is here (lastSeen). Written at most once a minute: online is in memory anyway. Its owner's
 * open windows (the admins', for the team's own computer) hear "devices" when it comes online and when it goes quiet,
 * never on each call.
 */
/**
 * A call from the device: it is on. `userAgent`: the Mac app names its version in every call ("CreatorToolsetMac/0.15.38"),
 * kept as the device's version (which models it runs: contracts/voice.ts macSince).
 */
export function touchDevice(id: string, userAgent?: string): void {
  const d = find(id);
  if (!d) return;
  const version = userAgent?.match(/^CreatorToolsetMac\/(\S{1,40})/)?.[1];
  if (version && version !== d.version) {
    d.version = version;
    persist();
  }
  if (!isOnline(id)) tell(d.owner);
  d.lastSeen = Date.now();
  if (d.lastSeen - persistedAt > 60_000) persist();
  clearTimeout(goingOff.get(id));
  const t = setTimeout(() => {
    goingOff.delete(id);
    if (find(id) && !isOnline(id)) tell(d.owner);
  }, ONLINE_MS + 1000);
  t.unref?.();
  goingOff.set(id, t);
}

export const deviceOf = (id: string): Device | undefined => {
  const d = find(id);
  return d && strip(d);
};

export const deviceExists = (id: string): boolean => !!find(id);

export const deviceName = (id: string): string => find(id)?.name ?? id;

export const isOnline = (id: string): boolean => {
  const last = find(id)?.lastSeen ?? 0;
  return last > 0 && Date.now() - last < ONLINE_MS;
};

/** Heard from within 2 min: a device quiet now is most likely restarting (an update), so a job for it waits instead of failing. */
export const seenLately = (d: Pick<Device, "lastSeen">): boolean => !!d.lastSeen && Date.now() - d.lastSeen < 120_000;

/** All that is known of a device that is not on now: "Ana's Mac hasn't answered for 3 min". Never a cause. */
export function quietLine(d: Pick<Device, "name" | "lastSeen">): string {
  const s = d.lastSeen ? Math.round((Date.now() - d.lastSeen) / 1000) : 0;
  const n = s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : s < 172_800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} days`;
  return s ? `${d.name} hasn't answered for ${n}` : `${d.name} hasn't answered yet`;
}

/** The device a `ctd_` Bearer token belongs to (boot.ts checks it before the cookie gate). */
export function deviceForToken(authorization: string | undefined): Device | null {
  const token = /^Bearer (.+)$/.exec(authorization ?? "")?.[1];
  if (!token || !TOKEN_RE.test(token)) return null;
  const hash = sha(token);
  const d = all().find((x) => x.tokenHash === hash);
  return d ? strip(d) : null;
}

/**
 * A device for `owner`; the token is returned once and never stored. Which earlier device it is (local first, P1):
 * - `machineId` given: the device with that machine id keeps its id and gets the new token (the same computer paired
 *   again); else the same owner's device of the same name that has no machine id yet (that computer before it sent one)
 *   is adopted the same way. A device with another machine id is never touched, whatever its name.
 * - no `machineId` (an app from before): the same owner's first device of the same name without a machine id keeps its
 *   id (the folders, balance and places that name it still point at it); the others of that name without one are
 *   dropped (`replaced`). A device that has a machine id is never taken.
 * A library-only worker (`work.libraryOnly`, the box's own token in its env file) is never adopted by a pairing with a
 * machine id (a helper app of the same name): that would refuse the worker. Its own re-pair (a pair code, no machine id)
 * keeps its id like any older app.
 * `replaced` ids move to the new one (moveProviders and whereis.ts aliasDevice, called by the route).
 * - `left`: a new machine id beside the same owner's device of the same name with another machine id, quiet for a day
 *   (that Mac lost its id): only its AI providers move to the new one (moveProviders, by the route); its record stays.
 */
export function pairDevice(owner: string, name: string, version?: string, machineId?: string): { device: Device; token: string; replaced: string[]; left: string[] } {
  const token = `ctd_${randomBytes(32).toString("base64url")}`;
  const mid = machineId && /^[\w-]{8,80}$/.test(machineId) ? machineId : undefined;
  const known = mid && (all().find((x) => x.owner === owner && x.machineId === mid) ?? all().find((x) => x.owner === owner && x.name === name && !x.machineId && !x.work?.libraryOnly));
  if (known) {
    Object.assign(known, { name, tokenHash: sha(token), machineId: mid, ...(version ? { version } : {}) });
    persist();
    tell(owner);
    return { device: strip(known), token, replaced: [], left: [] };
  }
  const same = mid ? [] : all().filter((x) => x.owner === owner && x.name === name && !x.machineId);
  const d: Stored = {
    id: same[0]?.id ?? `dev_${randomBytes(8).toString("hex")}`,
    owner,
    name,
    createdAt: Date.now(),
    tokenHash: sha(token),
    ...(version ? { version } : {}),
    ...(mid ? { machineId: mid } : {}),
  };
  const replaced = same.slice(1).map((x) => x.id);
  const left = mid ? all().filter((x) => x.owner === owner && x.name === name && x.machineId && x.machineId !== mid && !x.work?.libraryOnly && Date.now() - (x.lastSeen ?? x.createdAt) > LEFT_MS).map((x) => x.id) : [];
  list = all().filter((x) => !same.some((y) => y.id === x.id));
  list.push(d);
  persist();
  tell(owner);
  return { device: strip(d), token, replaced, left };
}

/** A report that names the computer's machine id stamps it on its device once (so a later pairing keeps the id). */
export function noteMachineId(id: string, machineId: unknown): void {
  const d = find(id);
  if (!d || d.machineId || typeof machineId !== "string" || !/^[\w-]{8,80}$/.test(machineId)) return;
  if (all().some((x) => x.owner === d.owner && x.machineId === machineId)) return;
  d.machineId = machineId;
  persist();
}

/**
 * A computer with no browser (a Linux helper, apps/helper) pairs with a code its owner gets in Settings → Devices → Add a
 * computer: 12 characters (60 bits), 10 minutes, one live code per account (a new one ends the older), and it works once:
 * any swap that names it uses it up. Kept in memory only and never logged; the swap is rate-limited by address
 * (api/devices.ts devicePairApp).
 */
export const PAIR_CODE_MS = 10 * 60_000;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const pairCodes = new Map<string, { owner: string; expiresAt: number }>();
const plainCode = (typed: string) => typed.toUpperCase().replace(/[^A-Z0-9]/g, "");

export function mintPairCode(owner: string, now = Date.now()): { code: string; expiresAt: number } {
  for (const [k, v] of pairCodes) if (v.expiresAt <= now || v.owner === owner) pairCodes.delete(k);
  const raw = Array.from({ length: 12 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join("");
  const expiresAt = now + PAIR_CODE_MS;
  pairCodes.set(raw, { owner, expiresAt });
  return { code: raw.match(/.{4}/g)!.join("-"), expiresAt };
}

/** The code's computer, paired for the account that made the code; null for a wrong, used or expired code (it is used up either way). */
export function pairWithCode(typed: string, name: string, version?: string, now = Date.now(), machineId?: string): ReturnType<typeof pairDevice> | null {
  const code = plainCode(typed);
  const hit = pairCodes.get(code);
  pairCodes.delete(code);
  // an account removed since it made the code pairs nothing (an open server's one account is in no list)
  if (!hit || hit.expiresAt <= now || (env.appSecret && !findUser(hit.owner))) return null;
  return pairDevice(hit.owner, name, version, machineId);
}

export const listDevices = (keep: (d: Device) => boolean): Device[] => all().filter((d) => keep(strip(d))).map(strip);

export function renameDevice(id: string, name: string): Device | undefined {
  const d = find(id);
  if (!d) return undefined;
  d.name = name;
  persist();
  tell(d.owner);
  return strip(d);
}

/**
 * Moves every provider that runs on one of `from` to `to`, or drops them when `to` is null, in the workspace's set and
 * in `owner`'s own set. A dropped provider that the default or a job points at: the default goes to the first one left,
 * the job's pick goes (it then uses the default). An account left with no provider loses its own set (it uses the
 * workspace's again). Writes go through providers.ts so its cache stays right.
 */
export async function moveProviders(owner: string, from: string[], to: string | null): Promise<void> {
  for (const scope of ["workspace", owner]) {
    const cur = scope === "workspace" ? providerSettings() : ownSettings(scope);
    if (!cur || !cur.instances.some((i) => from.includes(i.device ?? ""))) continue;
    if (to) {
      await saveSettings({ ...cur, instances: cur.instances.map((i) => (from.includes(i.device ?? "") ? { ...i, device: to } : i)) }, scope);
      continue;
    }
    const instances = cur.instances.filter((i) => !from.includes(i.device ?? ""));
    if (instances.length === 0 && scope !== "workspace") {
      await dropOwnSettings(scope);
      continue;
    }
    const left = (id: string) => instances.some((i) => i.id === id);
    const next: ProviderSettings = {
      instances,
      default: left(cur.default.instance) ? cur.default : { instance: instances[0]?.id ?? "", model: "", effort: cur.default.effort },
      jobs: Object.fromEntries(Object.entries(cur.jobs).filter(([, s]) => s && left(s.instance))),
    };
    await saveSettings(next, scope);
  }
}

/** Revoking deletes the record: its token stops working at once, and the providers that ran on it go with it. */
export async function revokeDevice(id: string): Promise<boolean> {
  const d = find(id);
  if (!d) return false;
  await moveProviders(d.owner, [id], null);
  list = all().filter((x) => x.id !== id);
  persist();
  tell(d.owner);
  return true;
}

/** Removes every device and pending pair code of a deleted account, and drops providers that ran on them. */
export async function dropUserDevices(owner: string): Promise<void> {
  if (!owner || owner === "workspace") return;
  for (const [k, v] of pairCodes) if (v.owner === owner) pairCodes.delete(k);
  const ids = all().filter((d) => d.owner === owner).map((d) => d.id);
  if (!ids.length) return;
  for (const id of ids) {
    clearTimeout(goingOff.get(id));
    goingOff.delete(id);
  }
  const shared = !findUser(owner) || findUser(owner)?.role === "admin";
  list = all().filter((d) => d.owner !== owner);
  persist();
  await moveProviders(owner, ids, null);
  await devicesSaved();
  if (shared) announceAdmins("devices");
  else announce(owner, "devices");
}

/** The editor step kinds a device declares (its claim). Written only when they change. */
export function setDeviceKinds(id: string, kinds: string[]): void {
  const d = find(id);
  if (!d || JSON.stringify(d.kinds ?? []) === JSON.stringify(kinds)) return;
  d.kinds = kinds;
  persist();
}

/** A computer's work package worker, by its last work claim (api/work/routes.ts). Written only when it changes. */
export function setDeviceWork(id: string, work: NonNullable<Device["work"]>): void {
  const d = find(id);
  if (!d || JSON.stringify(d.work ?? null) === JSON.stringify(work)) return;
  d.work = work;
  persist();
}

/** The shot description sheets a Mac keeps for this server (library/mac-look.ts). Written only when they change. */
export function setDeviceLooks(id: string, looks: NonNullable<Device["looks"]>): void {
  const d = find(id);
  if (!d || JSON.stringify(d.looks ?? null) === JSON.stringify(looks)) return;
  d.looks = looks;
  persist();
}

/** A computer's last test for helping with heavy work (lib/helper-check.ts); its owner's pages are told. */
export function setDeviceCheck(id: string, check: NonNullable<Device["check"]>): void {
  const d = find(id);
  if (!d) return;
  d.check = check;
  persist();
  tell(d.owner);
}

/** A computer's speech models (lib/computer-transcribe.ts). Written only when they change. */
export function setDeviceStt(id: string, stt: NonNullable<Device["stt"]>): void {
  const d = find(id);
  if (!d || JSON.stringify(d.stt) === JSON.stringify(stt)) return;
  d.stt = stt;
  persist();
  tell(d.owner);
}

// Keep a successful query through light reports and older on-disk Codex snapshots.
// The ids and the metadata must always come from the same report.
function keepCatalog<T extends MacReport["drivers"][number] | MacReport["homes"][number]>(row: T, prior?: T): T {
  if (!prior || (!prior.models?.length && !prior.modelInfo?.length)) return row;
  const stale = row.driver === "codex" && row.modelsCached === true && prior.modelsCached === false;
  if (!stale && (row.models?.length || row.modelInfo?.length)) return row;
  return { ...row, models: prior.models, modelInfo: prior.modelInfo, modelsCached: prior.modelsCached };
}

/** A device's report (the Mac relay `report`). */
export function saveReport(id: string, r: MacReport, version?: string): void {
  const d = find(id);
  if (!d) return;
  // Two reporters post for one Mac (the Mac app and the editor worker, same token), and one may send no disk list.
  // Keep prior disks when omitted unless the reporter explicitly sets disksCleared: true.
  const kept = d.report?.machine?.disks;
  if (r.machine) {
    const { disksCleared, ...rest } = r.machine;
    if (disksCleared === true && (!rest.disks || rest.disks.length === 0)) {
      r.machine = { ...rest, disks: [] };
    } else {
      r.machine = kept && !rest.disks ? { ...rest, disks: kept } : rest;
    }
  }
  // only the Mac app knows its Cache folder: the editor worker's report keeps it
  const cache = d.report?.machine?.cacheFolder;
  const picked = d.report?.machine?.cacheFolderPicked;
  if (r.machine && cache !== undefined && r.machine.cacheFolder === undefined) r.machine = { ...r.machine, cacheFolder: cache, cacheFolderPicked: picked };
  // preserve live model lists and metadata across light reports (e.g. folder scans that skip probing), unless a driver is gone or signed out
  if (d.report?.drivers?.length) {
    const prior = new Map(d.report.drivers.map((x) => [x.driver, x]));
    r.drivers = r.drivers.map((x) => !x.installed || x.signedIn === false ? x : keepCatalog(x, prior.get(x.driver)));
  }
  if (d.report?.homes?.length) {
    const key = (x: MacReport["homes"][number]) => `${x.driver}\0${x.home}`;
    const prior = new Map(d.report.homes.map((x) => [key(x), x]));
    const driverState = new Map(r.drivers.map((x) => [x.driver, x]));
    r.homes = r.homes.map((x) => {
      const ds = driverState.get(x.driver);
      if (ds && (!ds.installed || (ds.signedIn === false && (x.driver !== "codex" || isDefaultHome(x.driver, x.home))))) return x;
      return keepCatalog(x, prior.get(key(x)));
    });
  }
  // a CLI installed, signed in, on another plan, or with a new model list is a change setup shows, and so is the app's new version; the machine's
  // load in each report is not
  const priorSignedIn = new Map((d.report?.drivers ?? []).map((x) => [x.driver, x.signedIn]));
  const newlySignedIn = new Set(r.drivers.filter((x) => x.signedIn === true && priorSignedIn.get(x.driver) === false).map((x) => x.driver));
  if (newlySignedIn.size) clearSignInChecks(id, d.owner, newlySignedIn);
  const drivers = (x: MacReport | undefined) => JSON.stringify(x?.drivers ?? []);
  const homes = (x: MacReport | undefined) => JSON.stringify(x?.homes ?? []);
  // so is a shared drive connected, gone, away or back (Storage and the Help screen show which folders it reaches)
  const shares = (x: MacReport | undefined) => JSON.stringify((x?.machine?.disks ?? []).filter((k) => k.network).map((k) => [k.path, !!k.away]));
  const changed = drivers(d.report) !== drivers(r) || homes(d.report) !== homes(r) || shares(d.report) !== shares(r) || (!!version && version !== d.version);
  d.report = r;
  if (version) d.version = version;
  if (changed) tell(d.owner);
  persist();
}

/**
 * The machine block of a computer worker's work claim (api/work/machine.ts): its load and memory now, and the shares a
 * Linux computer has connected. A Mac's own report keeps its name, chip and disks; a claim that sends no disks keeps them
 * unless `disksCleared: true` is set.
 */
export function noteMachine(id: string, m: Machine): void {
  const d = find(id);
  if (!d) return;
  const old = d.report?.machine;
  const clearDisks = m.disksCleared === true && (!m.disks || m.disks.length === 0);
  const machine: Machine = {
    ...m,
    ...old,
    cpus: m.cpus,
    memGb: m.memGb,
    ...(m.freeGb !== undefined ? { freeGb: m.freeGb } : {}),
    ...(m.load !== undefined ? { load: m.load } : {}),
    ...(m.disks ? { disks: m.disks } : {}),
    ...(clearDisks ? { disks: [], disksCleared: true } : {}),
  };
  saveReport(id, { ...(d.report ?? { drivers: [], homes: [] }), at: d.report?.at ?? Date.now(), machine });
}

/**
 * The device as `viewer` may see it: a Mac it does not own shows no disks and no Cache folder. The team's AI worker (owner "workspace") keeps
 * its disks: only admins are sent it (devices.ts, providers.ts), and Storage and Network storage need them.
 */
export function forViewer(viewer: string, d: Device): Device {
  const r = d.report;
  if (d.owner === viewer || d.owner === "workspace" || !r?.machine || (!r.machine.disks && r.machine.cacheFolder === undefined)) return d;
  return { ...d, report: { ...r, machine: { ...r.machine, disks: undefined, cacheFolder: undefined, cacheFolderPicked: undefined } } };
}

const shortHost = (h: string) => h.toLowerCase().replace(/\.local$/, "");
/**
 * Is this paired computer the machine this server runs on (the server inside a person's Mac app, and that Mac's own
 * pairing)? By the host name its report gives; reporters differ in case and in ".local". No report yet: not known, so no.
 */
export function isThisMachine(id: string): boolean {
  const host = find(id)?.report?.machine?.host;
  return !!host && shortHost(host) === shortHost(hostname());
}

/**
 * `owner`'s computer whose report names host `host` (case and ".local" aside), the most recently seen: the device row
 * of a computer another worker on it knows only by host name (a plug-in's helper), so both share one weight.
 */
export function deviceByHost(owner: string, host: string): Device | undefined {
  const h = shortHost(host);
  return listDevices((x) => x.owner === owner && !!x.report?.machine?.host && shortHost(x.report.machine.host) === h).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0];
}

/** What the device reported last. */
export function reportOf(id: string): MacReport | null {
  return find(id)?.report ?? null;
}

/* ---- WS-15: Shared Agency Compute Pools & Configurable Slots ---- */

export const isDeviceScope = (v: unknown): v is DeviceScope => v === "personal" || v === "workspace" || v === "org";

/** Effective sharing scope of a device (defaults to "personal" for backwards compatibility). */
export const deviceScopeOf = (d: Pick<Device, "scope">): DeviceScope => (isDeviceScope(d.scope) ? d.scope : "personal");

/** Whether this device is shared beyond its owner ("workspace" or "org"). */
export const isSharedDevice = (d: Pick<Device, "scope">): boolean => deviceScopeOf(d) !== "personal";

/**
 * Maximum concurrent AI/work slots for a device:
 * 1. Explicit per-device `maxSlots` (clamped 1..64)
 * 2. Environment override (`CT_MAC_SLOTS` or `MAC_SLOTS`, clamped 1..64)
 * 3. Hardware auto-scale from reported CPU count (`floor(cpus / 2)` clamped 4..16 when `cpus >= 8`)
 * 4. `DEFAULT_MAC_SLOTS` (4)
 */
export function deviceMaxSlots(deviceOrId?: Pick<Device, "maxSlots" | "report"> | string | null): number {
  const d = typeof deviceOrId === "string" ? find(deviceOrId) : deviceOrId ?? undefined;
  const clamp = (n: number) => Math.max(1, Math.min(64, Math.floor(n)));
  if (typeof d?.maxSlots === "number" && Number.isFinite(d.maxSlots) && d.maxSlots >= 1) return clamp(d.maxSlots);
  const rawEnv = process.env.CT_MAC_SLOTS ?? process.env.MAC_SLOTS;
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    const parsed = Number(rawEnv);
    if (Number.isFinite(parsed) && parsed >= 1) return clamp(parsed);
  }
  const cpus = d?.report?.machine?.cpus;
  if (typeof cpus === "number" && Number.isFinite(cpus) && cpus >= 8) {
    return Math.max(DEFAULT_MAC_SLOTS, Math.min(16, Math.floor(cpus / 2)));
  }
  return DEFAULT_MAC_SLOTS;
}

export interface DevicePoolPatch {
  scope?: DeviceScope;
  workspaceIds?: string[];
  maxSlots?: number | null;
}

/** Validates an untrusted pool configuration patch (scope, workspaceIds, maxSlots). */
export function parseDevicePoolPatch(raw: unknown): DevicePoolPatch {
  if (!raw || typeof raw !== "object") throw new Error("Send a device pool object");
  const o = raw as Record<string, unknown>;
  const out: DevicePoolPatch = {};
  if (o.scope !== undefined) {
    if (!isDeviceScope(o.scope)) throw new Error('Device scope must be "personal", "workspace", or "org"');
    out.scope = o.scope;
  }
  if (o.workspaceIds !== undefined) {
    if (!Array.isArray(o.workspaceIds)) throw new Error("workspaceIds must be an array of workspace ids");
    const cleaned: string[] = [];
    for (const item of o.workspaceIds) {
      if (typeof item !== "string" || !WORKSPACE_ID_RE.test(item.trim())) throw new Error("Each workspace id must be 1–100 word or hyphen characters");
      cleaned.push(item.trim());
    }
    out.workspaceIds = [...new Set(cleaned)];
  }
  if (o.maxSlots !== undefined) {
    if (o.maxSlots === null) {
      out.maxSlots = null;
    } else if (typeof o.maxSlots === "number" && Number.isFinite(o.maxSlots) && o.maxSlots >= 1 && o.maxSlots <= 64) {
      out.maxSlots = Math.floor(o.maxSlots);
    } else {
      throw new Error("maxSlots must be a number between 1 and 64, or null");
    }
  }
  return out;
}

/** Updates a device's pool configuration (`scope`, `workspaceIds`, `maxSlots`) and persists it. */
export function updateDevicePool(id: string, patch: DevicePoolPatch): Device | undefined {
  const d = find(id);
  if (!d) return undefined;
  const wasShared = isSharedDevice(d);
  if (patch.scope !== undefined) {
    if (patch.scope === "personal") {
      delete d.scope;
      delete d.workspaceIds;
    } else {
      d.scope = patch.scope;
      if (patch.scope === "org" && patch.workspaceIds === undefined) delete d.workspaceIds;
    }
  }
  if (patch.workspaceIds !== undefined) {
    if (deviceScopeOf(d) === "workspace" && patch.workspaceIds.length) d.workspaceIds = [...new Set(patch.workspaceIds)];
    else delete d.workspaceIds;
  }
  if (patch.maxSlots !== undefined) {
    if (patch.maxSlots === null) delete d.maxSlots;
    else d.maxSlots = Math.max(1, Math.min(64, Math.floor(patch.maxSlots)));
  }
  persist();
  tell(d.owner);
  if (wasShared || isSharedDevice(d)) announceAdmins("devices");
  return strip(d);
}

export const setDeviceScope = (id: string, scope: DeviceScope, workspaceIds?: string[]): Device | undefined =>
  updateDevicePool(id, { scope, ...(workspaceIds !== undefined ? { workspaceIds } : {}) });

export const setDeviceMaxSlots = (id: string, maxSlots: number | null): Device | undefined =>
  updateDevicePool(id, { maxSlots });

export interface DeviceJobClaim {
  /** Account that asked for the job (editor/library/task `actor`). */
  actor?: string | null;
  /** Alias for `actor` when callers pass `{ owner }`. */
  owner?: string | null;
  /** Primary workspace id (team Workspace.id or brand/Workshop project id). */
  workspaceId?: string | null;
  /** Additional workspace ids associated with the job (e.g. both team workspace id and brand project id). */
  workspaceIds?: ReadonlyArray<string | null | undefined>;
}

function workspacesForUser(username: string): Workspace[] {
  try {
    const mod = workspaces as typeof workspaces & { workspacesOf?: (u: string) => Workspace[] };
    if (typeof mod.workspacesOf === "function") return mod.workspacesOf(username);
    const w = workspaces.workspaceOf(username);
    return w ? [w] : [];
  } catch {
    return [];
  }
}

function safeWorkspaceById(id: string): Workspace | null {
  try {
    return workspaces.workspaceById(id);
  } catch {
    return null;
  }
}

/**
 * Shared compute pool predicate: whether `device` is authorized to claim or run `job`.
 * - Owner match (`device.owner === jobActor`) always succeeds without touching workspaces.json.
 * - `"personal"` devices only ever run their own owner's jobs.
 * - `"workspace"` devices run jobs for actors in an authorized team workspace (`Workspace.id`) or brand project
 *   listed in `device.workspaceIds`, enforcing strict cross-workspace isolation.
 * - `"org"` devices run jobs for any actor sharing a team workspace with `device.owner` (or any non-visitor for
 *   dedicated `"workspace"`-owned devices).
 */
export function canClaimFor(device: Pick<Device, "owner" | "scope" | "workspaceIds">, job: DeviceJobClaim): boolean {
  const actor = job.actor ?? job.owner ?? null;
  if (!actor) return false;
  if ((findUser(actor)?.role as string | undefined) === "visitor") return false;
  if (device.owner === actor) return true;

  const scope = deviceScopeOf(device);
  if (scope === "personal") return false;

  const ownerIsSystem = device.owner === "workspace";
  const actorTeams = workspacesForUser(actor);
  const ownerTeams = ownerIsSystem ? [] : workspacesForUser(device.owner);
  const sharedTeams = ownerIsSystem
    ? actorTeams.filter((w) => w.members.some((m) => m.role === "owner" && findUser(m.username)?.role === "admin"))
    : actorTeams.filter((aw) => ownerTeams.some((ow) => ow.id === aw.id));

  const explicit = [...new Set([job.workspaceId, ...(job.workspaceIds ?? [])].filter((id): id is string => typeof id === "string" && id.length > 0))];
  const explicitTeamIds = explicit.filter((id) => !!safeWorkspaceById(id));

  if (scope === "org") {
    if (ownerIsSystem && findUser(actor)?.role === "admin") return true;
    if (!sharedTeams.length) return false;
    if (explicitTeamIds.length > 0) {
      return explicitTeamIds.some((wsId) => sharedTeams.some((w) => w.id === wsId));
    }
    return true;
  }

  // scope === "workspace"
  const allowed = (device.workspaceIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
  if (!allowed.length) return false;

  if (explicitTeamIds.length > 0) {
    return explicitTeamIds.some((wsId) => {
      if (!allowed.includes(wsId)) return false;
      const w = safeWorkspaceById(wsId);
      if (!w) return false;
      const actorIn = !!workspaces.memberIn(w, actor);
      const ownerIn = ownerIsSystem || !!workspaces.memberIn(w, device.owner);
      return actorIn && ownerIn;
    });
  }

  const hasBrandInTeam = (w: (typeof sharedTeams)[number], wsId: string): boolean => {
    const m = workspaces.memberIn(w, actor);
    if (!m) return false;
    if (m.workspaces?.includes(wsId) || m.workspaceRoles?.[wsId]) return true;
    if (m.role === "owner" && workspaces.workspaceRoleOf(actor, wsId) === "owner") return true;
    return false;
  };

  // Explicit brand/project targets (excluding the actor's own bare personal home id unless explicitly listed on the device)
  const explicitTargets = explicit.filter((id) => id !== actor || allowed.includes(id));
  if (explicitTargets.length > 0) {
    return explicitTargets.some((wsId) => {
      if (allowed.includes(wsId)) {
        if (sharedTeams.some((w) => hasBrandInTeam(w, wsId))) return true;
        if (ownerIsSystem && findUser(actor)?.role === "admin") return true;
      }
      // Team-level device serving a brand workspace that actor is explicitly authorized for inside that team
      return sharedTeams.some((w) => allowed.includes(w.id) && hasBrandInTeam(w, wsId));
    });
  }

  // No explicit target workspace named: allow when the device is scoped to a team Workspace.id shared by actor and owner
  if (sharedTeams.some((w) => allowed.includes(w.id))) return true;

  return false;
}

/** All devices authorized to claim work for `actor` in `workspace` (personal devices + authorized shared pool devices). */
export function devicesForActor(
  actor: string,
  workspace?: string | null | ReadonlyArray<string | null | undefined>,
  extra?: (d: Device) => boolean,
): Device[] {
  const claim: DeviceJobClaim = Array.isArray(workspace) ? { actor, workspaceIds: workspace } : { actor, workspaceId: (workspace as string | null | undefined) ?? null };
  return listDevices((d) => canClaimFor(d, claim) && (!extra || extra(d)));
}

/** Whether at least one online device (personal or shared pool) can serve `actor` in `workspace`. */
export function hasReachableDeviceFor(
  actor: string,
  workspace?: string | null | ReadonlyArray<string | null | undefined>,
  extra?: (d: Device) => boolean,
): boolean {
  return devicesForActor(actor, workspace, (d) => isOnline(d.id) && (!extra || extra(d))).length > 0;
}

/** Whether `owner` owns at least one shared ("workspace" or "org") device. */
export const ownerHasSharedDevice = (owner: string): boolean => all().some((d) => d.owner === owner && isSharedDevice(d));

