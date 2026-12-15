import { useCallback, useEffect, useRef, useState } from "react";
import type { CatalogEntry } from "@contracts/pack-catalog";
import { useCachedLoad } from "@/lib/local-cache";
import { browseCatalog, catalogUpdates, json, OTHER_UPDATES, SKILL_UPDATES } from "@/lib/pack-catalog";
import { useMe } from "@/lib/auth";
import type { ServerPluginInfo } from "@/lib/plugin";
import type { FolderPlugins } from "@/lib/folder-plugins";
import { listInstalled } from "./packs-api";

/** The installed list is local. Only Community needs catalog checks for packs without skills. */
export function useInstalledPacks(active = true, includeOther = false) {
  const me = useMe();
  const writable = !!me && !me.viewOnly;
  const live = { topic: ["packs", "pack-catalog"], own: true };
  const mine = useCachedLoad(active ? "/api/packs" : null, listInstalled, live);
  const skills = useCachedLoad(active ? SKILL_UPDATES : null, () => catalogUpdates(SKILL_UPDATES, writable), live);
  const other = useCachedLoad(includeOther ? OTHER_UPDATES : null, () => catalogUpdates(OTHER_UPDATES, writable), live);
  const installed = mine.data;
  const updates = [...(skills.data ?? []), ...(other.data ?? [])].filter(u =>
    installed?.some(p => p.id === u.id && p.version === u.installed && p.source !== "file"));
  return { installed, updates, error: mine.error, refreshAfterWrite: mine.refreshAfterWrite };
}

/**
 * The catalog, the account's installed packs and the waiting updates, for the whole window: each is its saved copy at
 * once, read again when the window opens and when a pack is installed, updated or removed (here or in another window).
 */
export function useCommunityData() {
  // Separately from the account's packs, so a server with the catalog off still lists what's installed.
  const catalog = useCachedLoad<CatalogEntry[]>("/api/pack-catalog/public", () => browseCatalog(), { own: true });
  const mine = useInstalledPacks(true, true);
  // The server's plug-ins (api/lib/plugin.ts describeServerPlugins). Best effort: without it the web half still lists.
  const plugins = useCachedLoad<ServerPluginInfo[]>("/api/plugins", () =>
    fetch("/api/plugins")
      .then((r) => json<{ plugins: ServerPluginInfo[] }>(r))
      .then((j) => j.plugins),
  );
  // The plug-ins in the person's own folder, on the Mac app's server (api/lib/folder-plugins.ts). Nothing anywhere else.
  // Never a saved copy: a row's switch shows what the server runs now.
  const [folderPlugins, setFolderPlugins] = useState<FolderPlugins | null>(null);
  const live = useRef(true);
  const refreshFolder = useCallback(
    () =>
      fetch("/api/plugins/folder")
        .then((r) => json<FolderPlugins>(r))
        .then((j) => void (live.current && setFolderPlugins(j)))
        .catch(() => {}),
    [],
  );
  useEffect(() => {
    live.current = true;
    void refreshFolder();
    return () => {
      live.current = false;
    };
  }, [refreshFolder]);
  const refreshCatalog = catalog.refresh;
  const refreshMine = mine.refreshAfterWrite;
  const reload = useCallback(
    () => {
      void refreshCatalog().catch(() => {});
      void refreshFolder();
      return refreshMine().catch(() => {});
    },
    [refreshCatalog, refreshMine, refreshFolder],
  );
  return {
    catalog: catalog.data,
    catalogError: catalog.data ? null : catalog.error || null,
    installed: mine.installed,
    updates: mine.updates,
    error: mine.installed ? null : mine.error || null,
    reload,
    serverPlugins: plugins.data ?? [],
    folderPlugins,
  };
}
