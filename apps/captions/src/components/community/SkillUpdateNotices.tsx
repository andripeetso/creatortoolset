import { useEffect, useEffectEvent } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { SLOT_TOOL } from "@contracts/packs";
import { canChange, useAuth, useMe } from "@/lib/auth";
import { refreshCached } from "@/lib/local-cache";
import { catalogUpdates, SKILL_UPDATES, updateCatalogPack } from "@/lib/pack-catalog";

const HOUR = 60 * 60 * 1000;

/** A fresh check on open, hourly while in use, and after coming back online. Never act on a cached offer. */
export function SkillUpdateNotices() {
  const me = useMe();
  const username = me && !me.viewOnly ? me.username : null;
  const navigate = useNavigate();
  const check = useEffectEvent(async (account: string, signal: AbortSignal) => {
    const rows = await refreshCached(SKILL_UPDATES, () => {
      const current = useAuth.getState().me;
      if (current?.username !== account || current.viewOnly) throw new Error("Account changed");
      return catalogUpdates(SKILL_UPDATES, true);
    });
    if (!rows || signal.aborted) return;
    const waiting: { key: string; latest: string; name: string }[] = [];
    const automatic: { id: string; installed: string; latest: string }[] = [];
    for (const { id, installed, latest, skill } of rows) {
      if (!latest || !skill || !skill.slots.every(slot => canChange(me, SLOT_TOOL[slot]))) continue;
      if (skill.autoUpdate) {
        automatic.push({ id, installed, latest });
        continue;
      }
      const key = `ct:skill-update:${account}:${id}`;
      try {
        if (localStorage.getItem(key) === latest) continue;
      } catch { /* The notice still works with local storage off. */ }
      waiting.push({ key, latest, name: skill.name });
    }
    if (waiting.length) {
      toast(waiting.length === 1 ? "Community skill update available" : `${waiting.length} Community updates available`, {
        id: "community-skill-updates",
        description: waiting.map(item => item.name).join(", "),
        action: { label: "View updates", onClick: () => navigate("/community/skills") },
      });
      for (const { key, latest } of waiting) {
        try { localStorage.setItem(key, latest); } catch { /* Storage is optional. */ }
      }
    }
    for (const { id, installed, latest } of automatic) {
      if (signal.aborted) return;
      // Retry failed downloads on the next check without prompting.
      await updateCatalogPack(id, installed, latest, true).catch(() => {});
    }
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
