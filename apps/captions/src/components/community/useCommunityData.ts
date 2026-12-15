import type { InstalledPack } from "@contracts/packs";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CatalogEntry, UpdateRow } from "@contracts/pack-catalog";
import { useCachedLoad } from "@/lib/local-cache";
import { browseCatalog, catalogUpdates, json, reconcileRemovals } from "@/lib/pack-catalog";
import { useAuth, useMe } from "@/lib/auth";
import type { ServerPluginInfo } from "@/lib/plugin";
import type { FolderPlugins } from "@/lib/folder-plugins";
import { listInstalled } from "./packs-api";

/** Community and Settings share a snapshot so an update replaces the controls and skill text together. */
export function useInstalledPacks(active = true) {
  const me = useMe();
  const mine = useCachedLoad<{ updates: UpdateRow[]; installed: InstalledPack[] }>(
    active ? "community/mine" : null,
    async () => {
      const updates = await catalogUpdates().catch(() => [] as UpdateRow[]);
      if (me && !me.viewOnly && me === useAuth.getState().me) await reconcileRemovals(updates);
      return { updates, installed: await listInstalled() };
    },
    { topic: ["packs", "pack-catalog"], own: true },
  );
  const refresh = mine.refresh;
  useEffect(() => {
    if (!active) return;
    const published = () => void refresh().catch(() => {});
    window.addEventListener("ct-skill-updates", published);
    return () => window.removeEventListener("ct-skill-updates", published);
  }, [active, refresh]);
  return mine;
}
/**
 * The catalog, the account's installed packs and the waiting updates, for the whole window: each is its saved copy at
 * once, read again when the window opens and when a pack is installed, updated or removed (here or in another window).
 */
export function useCommunityData() {
  // Separately from the account's packs, so a server with the catalog off still lists what's installed.
  const catalog = useCachedLoad<CatalogEntry[]>("/api/pack-catalog/public", () => browseCatalog(), { own: true });
  const mine = useInstalledPacks();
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
    () => Promise.all([refreshCatalog().catch(() => {}), refreshMine().catch(() => {}), refreshFolder()]).then(() => undefined),
    [refreshCatalog, refreshMine, refreshFolder],
  );
  return {
    catalog: catalog.data,
    catalogError: catalog.data ? null : catalog.error || null,
    installed: mine.data?.installed ?? null,
    updates: mine.data?.updates ?? [],
    error: mine.data ? null : mine.error || null,
    reload,
    serverPlugins: plugins.data ?? [],
    folderPlugins,
  };
}
