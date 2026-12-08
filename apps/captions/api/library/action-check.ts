import { actionCard, type ActionAsk, type ActionNeeded } from "../../contracts/library";
import type { Device } from "../../contracts/providers";
import { folderIn } from "../../contracts/storage";
import { deviceByHost, deviceOf, devicesForActor, listDevices } from "../lib/devices";
import { ensureUseFolder, storageOf } from "../devices-storage";
import { findUser } from "../users";
import { offlineOf } from "../work/offline";
import { setupNeeded } from "./access";

/** The ask of a card, without what its card said. */
const askOf = ({ title: _t, line: _l, actions: _a, missing: _m, ...ask }: ActionNeeded): ActionAsk => ask as ActionAsk;

const shortHost = (h: string) => h.toLowerCase().replace(/\.local$/, "");

/** Finds the most recently seen computer matching `host` that `username` may use in `workspace` (own first, then authorized team workers). */
function deviceByHostFor(username: string, host: string, workspace?: string): Device | undefined {
  const own = deviceByHost(username, host);
  if (own) return own;
  const h = shortHost(host);
  const matchesHost = (x: Device) => !!x.report?.machine?.host && shortHost(x.report.machine.host) === h;
  const team = devicesForActor(username, workspace || null, matchesHost);
  if (findUser(username)?.role === "admin") {
    for (const d of listDevices((x) => x.owner === "workspace" && matchesHost(x))) {
      if (!team.some((t) => t.id === d.id)) team.push(d);
    }
  }
  return team.sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0];
}

/**
 * A card asked again (its Retry, GET /api/assistant/action/:id): the card as it stands now, or null once its goal is
 * reached. A computer it could not find is looked for again by the name it had; found, its folder is asked for there.
 */
export async function recheckAction(username: string, a: ActionNeeded): Promise<ActionNeeded | null> {
  if (a.kind === "setup") return setupNeeded(username, a.workspace || undefined);
  if (a.kind === "downloads") return (offlineOf(username).downloads?.[a.libraryId]?.mode ?? "none") === "none" ? a : null;
  const role = a.kind === "projects" ? "projects" : "library";
  const d = a.device ? deviceOf(a.device) : a.deviceName ? deviceByHostFor(username, a.deviceName, a.workspace) : undefined;
  if (!d) return actionCard(askOf(a));
  if (a.device) {
    const has = (await storageOf(username)).folders.some((f) => f.role === role && f.origin.host === d.id && folderIn(f, (w) => w === a.workspace));
    return has ? null : actionCard(askOf(a));
  }
  const r = await ensureUseFolder(username, a.workspace, role, d.id);
  return "wait" in r ? r.wait : "error" in r ? actionCard(askOf(a)) : null;
}
