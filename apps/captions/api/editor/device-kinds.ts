import { CARDS_DRAW_KIND, LOOKAWAY_KIND, RESOLVE_KIND } from "../../contracts/devices";

/**
 * Registry of device-executed AI Editor step kinds, kept in a leaf module so `reach.ts`
 * can check `usesFootage` without importing `engine.ts` (breaking the reach <-> engine cycle).
 */
export interface DeviceKindSpec {
  source: "device";
  next: string[];
  /** false when the step never reads the edit's footage (it goes to any computer, api/editor/reach.ts) */
  footage?: false;
}

const DEVICE_KINDS: Record<string, DeviceKindSpec> = {
  // the Resolve bridge (Mac app): handed out only with a Resolve pack installed (api/devices.ts)
  [RESOLVE_KIND]: { source: "device", next: [] },
  // a Mac draws an edit's cards in its sandbox (cards/step.ts asks, cards/device.ts answers)
  [CARDS_DRAW_KIND]: { source: "device", next: [], footage: false },
  // a Mac finds where the eyes leave the lens in a version's camera takes (broll.ts asks and waits, lookaway.ts answers)
  [LOOKAWAY_KIND]: { source: "device", next: [] },
};

/** A device kind that reads the edit's footage: it goes only to a computer that can get at the files (api/editor/reach.ts). */
export const usesFootage = (kind: string): boolean => DEVICE_KINDS[kind]?.source === "device" && DEVICE_KINDS[kind]!.footage !== false;

/** Registers kinds that a device runs. Called once per kind (at boot, or by tests). */
export function registerDeviceKinds(kindsList: string[], coreNames?: ReadonlySet<string>): void {
  for (const k of kindsList) if (!DEVICE_KINDS[k] && !coreNames?.has(k)) DEVICE_KINDS[k] = { source: "device", next: [] };
}

export function deviceKindSpecs(): Record<string, DeviceKindSpec> {
  return DEVICE_KINDS;
}
