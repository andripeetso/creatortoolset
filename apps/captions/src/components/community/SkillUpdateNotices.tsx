import { useEffect, useEffectEvent } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { SLOT_TOOL } from "@contracts/packs";
import { canChange, useMe } from "@/lib/auth";
import { catalogUpdates, reconcileRemovals, updateCatalogPack } from "@/lib/pack-catalog";

const HOUR = 60 * 60 * 1000;

/** A fresh check on open, hourly while in use, and after coming back online. Never act on a cached offer. */
export function SkillUpdateNotices() {
  const me = useMe();
  const username = me && !me.viewOnly ? me.username : null;
  const navigate = useNavigate();
  const check = useEffectEvent(async (account: string, signal: AbortSignal) => {
    const rows = await catalogUpdates(true, signal);
    if (signal.aborted) return;
    await reconcileRemovals(rows);
    const waiting: string[] = [];
    for (const { id, installed, latest, skill } of rows) {
      if (signal.aborted) return;
      if (!latest || !skill || !skill.slots.every(slot => canChange(me, SLOT_TOOL[slot]))) continue;
      if (skill.autoUpdate) {
        // A failed download leaves the installed version intact. Retry on the next check without prompting.
        await updateCatalogPack(id, installed, latest, true).catch(() => {});
        continue;
      }
      if (signal.aborted) return;
      const key = `ct:skill-update:${account}:${id}`;
      try {
        if (localStorage.getItem(key) === latest) continue;
        localStorage.setItem(key, latest);
      } catch { /* The notice still works with local storage off. */ }
      waiting.push(skill.name);
    }
    if (!waiting.length || signal.aborted) return;
    // A catalog publication has no local write to wake up an already open Settings or Community list.
    window.dispatchEvent(new Event("ct-skill-updates"));
    toast(waiting.length === 1 ? "Community skill update available" : `${waiting.length} Community updates available`, {
      id: "community-skill-updates",
      description: waiting.join(", "),
      action: { label: "View updates", onClick: () => navigate("/community/skills") },
    });
  });

  useEffect(() => {
    if (!username) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let due = 0;
    let busy = false;
    const run = () => {
      if (document.hidden || busy) return;
      window.clearTimeout(timer);
      if (Date.now() < due) {
        timer = window.setTimeout(run, due - Date.now());
        return;
      }
      busy = true;
      void check(username, controller.signal).catch(() => {}).finally(() => {
        busy = false;
        due = Date.now() + HOUR;
        if (!controller.signal.aborted) timer = window.setTimeout(run, HOUR);
      });
    };
    const retry = () => { due = 0; run(); };
    run();
    document.addEventListener("visibilitychange", run);
    window.addEventListener("online", retry);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", run);
      window.removeEventListener("online", retry);
      toast.dismiss("community-skill-updates");
    };
  }, [username]);
  return null;
}
