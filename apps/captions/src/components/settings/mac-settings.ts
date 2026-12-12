import type { ProvidersView } from "@contracts/providers";
import type { SearchHit } from "./search";
import type { SettingsEntry } from "@/lib/plugin";
import { navBlocks } from "./nav";

// Keep the plug-in API's ownership groups. Only the Mac window subdivides the long personal list.
export function macSettingsBlocks(list: SettingsEntry[]) {
  return navBlocks(list).flatMap((block) => {
    if (block.heading !== "You") return [block];
    const app: SettingsEntry[] = [];
    const ai: SettingsEntry[] = [];
    const connections: SettingsEntry[] = [];
    for (const entry of block.items) {
      if (entry.id === "assistant" || entry.id === "providers") ai.push(entry);
      else if (["devices", "servers", "own-ai"].includes(entry.id)) connections.push(entry);
      else app.push(entry);
    }
    return [
      { heading: "App", items: app },
      { heading: "AI", items: ai },
      { heading: "Connections", items: connections },
    ].filter(({ items }) => items.length > 0);
  });
}

export const assistantRows = new Set(["ask-fit", "mac-permissions", "auto-resume-limited", "snooze-limited"]);
const jobRows = new Set(["tool-ai", "default-ai"]);
const usageRows = new Set(["your-plan", "usage-page"]);

/** Old bookmarks and search results both enter through the same address. Keep the view when the row hash clears. */
export function macSettingsDestination(section: string, hash: string) {
  const id = hash.slice(1);
  if (section === "general" && assistantRows.has(id)) return "/settings/assistant";
  if (section === "providers" && jobRows.has(id)) return "/settings/providers?view=jobs";
  if (section === "providers" && usageRows.has(id)) return "/settings/providers?view=usage";
  return null;
}

/** The same personal or shared set as Providers, from this account's warmed list. Search never starts a test. */
export function providerSearchHits(query: string, view: ProvidersView | null, admin: boolean): SearchHit[] {
  if (!view || !query.trim()) return [];
  const set = admin && !view.own?.instances.length ? view.workspace?.settings : view.own;
  if (!set) return [];
  const words = query.toLowerCase().trim().split(/\s+/);
  return set.instances.flatMap((instance) => {
    const computer = view.devices.find((d) => d.id === instance.device)?.name;
    const terms = [instance.name, instance.driver, computer].join(" ").toLowerCase();
    if (!words.every((word) => terms.includes(word))) return [];
    return [{
      section: "providers", sub: encodeURIComponent(instance.id), title: instance.name,
      sectionTitle: computer ? `Providers › ${computer}` : "Providers",
    }];
  });
}
