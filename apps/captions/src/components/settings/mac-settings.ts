import type { ProvidersView } from "@contracts/providers";
import type { SearchRow } from "./search";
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
      if (entry.id === "assistant" || entry.id === "skills" || entry.id === "providers") ai.push(entry);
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

/** An admin without personal providers edits the server's set. Members only edit their own. */
export function providerPages(view: ProvidersView, admin: boolean) {
  const toOwn = !admin || !!view.own?.instances.length;
  const editing = toOwn ? view.own : (view.workspace?.settings ?? null);
  const readOnly = !admin && !view.own;
  const usage = !readOnly && view.devices.length > 0;
  return { toOwn, editing, readOnly, usage, jobs: usage && !!editing?.instances.length };
}

/** Put accounts in the search index before ranking, alongside the rows available on this Mac. */
export function macSearchIndex(index: readonly SearchRow[], view: ProvidersView | null, admin: boolean): SearchRow[] {
  const pages = view && providerPages(view, admin);
  const rows = index.filter((r) => {
    if (r.section !== "providers") return true;
    if (jobRows.has(r.id)) return pages?.jobs;
    if (usageRows.has(r.id)) return pages?.usage;
    return true;
  });
  if (view && pages?.usage) {
    for (const instance of pages.editing?.instances ?? []) {
      const computer = view.devices.find((d) => d.id === instance.device)?.name;
      rows.push({
        section: "providers", sub: encodeURIComponent(instance.id), id: "", title: instance.name,
        sectionTitle: computer ? `Providers › ${computer}` : "Providers", keywords: [instance.driver],
      });
    }
  }
  return rows;
}
