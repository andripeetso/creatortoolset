import { useEffect } from "react";
import { toast } from "sonner";
import { thisMacBridge } from "./thisMac";

type Space = { system?: number; data?: number; same?: boolean };
export function diskWarning({ system, data, same }: Space) {
  const low = (bytes?: number) => bytes !== undefined && bytes < 20e9;
  if (!low(system) && !low(data)) return;
  const name = same ? "System and data disk" : low(system) && low(data) ? "System disk and data disk" : low(system) ? "System disk" : "Data disk";
  const sizes = (same ? [Math.min(system ?? Infinity, data ?? Infinity)] : [system, data]).filter(low).map((n) => `${(n! / 1e9).toFixed(1)} GB`);
  return `${name} · ${sizes.join(" and ")} free`;
}

/** One notice per low-space episode. Keep working and never delete files automatically. */
export function useDiskWarning() {
  useEffect(() => {
    const bridge = thisMacBridge();
    if (!bridge) return;
    let live = true, busy = false, previous = "";
    const check = async () => {
      if (document.hidden || busy) return;
      busy = true;
      const space = await bridge.postMessage("disk-space").catch(() => null) as Space | null;
      busy = false;
      if (!live || !space) return;
      const warning = diskWarning(space);
      const name = warning?.split(" · ")[0] ?? "";
      if (name === previous) return;
      previous = name;
      if (!warning) toast.dismiss("low-disk");
      else toast.warning(warning, { id: "low-disk", description: "Free up space before importing or exporting more videos.", duration: 15000 });
    };
    void check();
    const timer = window.setInterval(check, 60_000);
    window.addEventListener("focus", check);
    return () => { live = false; window.clearInterval(timer); window.removeEventListener("focus", check); };
  }, []);
}
