import { useLocation, useSearchParams } from "react-router";
import { toast } from "sonner";
import { SHAREABLE_TOOLS, type FolderTool, type ToolFolder, type ToolFolders } from "@contracts/folders";
import { askFolderName, askRename, folderOptions, folderPath } from "@/components/browse/browse";
import { byName, matches } from "@/components/browse/views";
import { confirmDialog } from "@/lib/dialogs";
import { canChange, useMe } from "@/lib/auth";
import { useCachedLoad } from "@/lib/local-cache";
import { json } from "@/lib/uploads";
import { undoable } from "@/lib/undo";

/**
 * Folders in a tool with none of its own (api/folders.ts): the person's folders and which item is in which. The open
 * folder is the page's `?f=`. A search looks everywhere: the folders whose names match and the items from every folder.
 */

const url = (t: FolderTool) => `/api/folders/${t}`;
const send = <T>(u: string, method: string, body?: unknown) =>
  fetch(u, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }).then((r) => json<T>(r));

export const getFolders = (t: FolderTool) => send<ToolFolders>(url(t), "GET");
export const makeFolder = (t: FolderTool, name: string, parentId: string | null) => send<ToolFolder>(url(t), "POST", { name, parentId });
export const patchFolder = (t: FolderTool, id: string, patch: { name?: string; parentId?: string | null }) => send<ToolFolder>(`${url(t)}/${id}`, "PATCH", patch);
export const deleteFolder = (t: FolderTool, id: string) => send<{ ok: true }>(`${url(t)}/${id}`, "DELETE");
export const shareFolder = (t: FolderTool, id: string) => send<ToolFolder>(`${url(t)}/${id}/share`, "POST");
export const unshareFolder = (t: FolderTool, id: string) => send<ToolFolder>(`${url(t)}/${id}/share`, "DELETE");
/** The page a shared folder's link opens (App.tsx); only Video Notes has one. */
export const sharedFolderUrl = (token: string) => `${window.location.origin}/clips/f/${token}`;
export const moveItems = (t: FolderTool, ids: string[], folderId: string | null) => send<{ items: ToolFolders["items"] }>(`${url(t)}/items`, "PUT", { ids, folderId });

const EMPTY: ToolFolders = { folders: [], items: {} };

/** What deleting a folder does to the items in it, for a tool whose items have a trash. */
export interface FolderTrash {
  del: (id: string) => Promise<unknown>;
  restore: (id: string) => Promise<unknown>;
  /** read the tool's list again, once the items are deleted or back */
  changed: () => unknown;
  /** one item, for the error: "edit" */
  noun: string;
}

/**
 * `enabled` false: no folders asked for (a page used without an account). `trash`: deleting a folder deletes the items
 * in it too (the Editor's projects), and its Undo brings them back; without it they move up one level.
 */
export function useToolFolders<T extends { id: string }>(tool: FolderTool, items: T[], q: string, enabled = true, trash?: FolderTrash) {
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  const load = useCachedLoad<ToolFolders>(enabled ? url(tool) : null, () => getFolders(tool));
  // the tool on Read for this account: folders open, nothing in them changes
  const editable = canChange(useMe(), tool);
  const data = load.data ?? EMPTY;
  const folderIds = new Set<string>();
  const childCounts = new Map<string, number>();
  for (const { id, parentId } of data.folders) {
    folderIds.add(id);
    if (parentId !== null) childCounts.set(parentId, (childCounts.get(parentId) ?? 0) + 1);
  }
  /** the folder an item is in; null at the top (or when its folder is gone) */
  const folderOf = (id: string) => {
    const f = data.items[id];
    return f && folderIds.has(f) ? f : null;
  };
  const asked = params.get("f");
  const open = asked && folderIds.has(asked) ? asked : null;
  const searching = !!q.trim();
  // Cards need both pictures and counts. Group this render's items once, in the order the tool supplied.
  const contents = new Map<string, T[]>();
  const here: T[] = [];
  items.forEach((item) => {
    const fid = folderOf(item.id);
    if (!searching && fid === open) here.push(item);
    if (fid === null) return;
    const group = contents.get(fid);
    if (group) group.push(item);
    else contents.set(fid, [item]);
  });
  const inside = (fid: string) => contents.get(fid)?.slice() ?? [];
  let destinations: ReturnType<typeof folderOptions<ToolFolder>> | undefined;
  const set = (change: (d: ToolFolders) => ToolFolders) => load.set((d) => change(d ?? EMPTY));
  const again = () => void load.refresh().catch(() => {});

  return {
    open,
    trail: folderPath(data.folders, open),
    /** the folders on screen: in the open one, or every one whose name matches the search */
    folders: (searching ? data.folders.filter((f) => matches(q, f.name)) : data.folders.filter((f) => f.parentId === open)).sort(byName),
    /** the items on screen: in the open folder, or every match when searching */
    here: searching ? items : here,
    inside,
    /** "3 items", the folders inside counted too */
    countOf: (fid: string) => (contents.get(fid)?.length ?? 0) + (childCounts.get(fid) ?? 0),
    to: (fid: string | null) => (fid ? `${pathname}?f=${fid}` : pathname),
    /** "Move to": the top, then every folder under its parent; not the one it is in */
    options: (current: string | null) => {
      destinations ??= folderOptions(data.folders);
      return [
        ...(current ? [{ id: null, name: "Top level", depth: 0 }] : []),
        ...destinations.filter((f) => f.id !== current).map((f) => ({ ...f })),
      ];
    },
    folderOf,
    /** the dataTransfer type this tool's items carry when dragged onto a folder */
    dragType: `application/x-ct-${tool}-item`,
    /** what an item's card or row spreads, so it can be dragged onto a folder */
    drag: (id: string) => ({
      draggable: true,
      onDragStart: (e: React.DragEvent) => {
        e.dataTransfer.setData(`application/x-ct-${tool}-item`, id);
        e.dataTransfer.effectAllowed = "move";
      },
    }),
    newFolder: async () => {
      const name = await askFolderName();
      if (name) await makeFolder(tool, name, open).then(again);
    },
    rename: async (f: ToolFolder) => {
      const name = await askRename("Rename folder", f.name);
      if (!name) return;
      set((d) => ({ ...d, folders: d.folders.map((x) => (x.id === f.id ? { ...x, name } : x)) }));
      await patchFolder(tool, f.id, { name }).finally(again);
    },
    /** No question first: what was in it moves up one level (or is deleted, with `trash`), and ⌘Z makes the folder again with all of it back inside. */
    remove: async (f: ToolFolder) => {
      const assigned = Object.keys(data.items).filter((id) => data.items[id] === f.id);
      const kids = data.folders.filter((x) => x.parentId === f.id);
      // Check membership at deletion time in case the tool changed its list since the cards rendered.
      const doomed = trash ? items.filter((i) => folderOf(i.id) === f.id).map((i) => i.id) : [];
      set((d) => ({ ...d, folders: d.folders.filter((x) => x.id !== f.id), items: Object.fromEntries(Object.entries(d.items).filter(([id]) => !doomed.includes(id))) }));
      const tried = trash ? await Promise.allSettled(doomed.map((id) => trash.del(id))) : [];
      const gone = doomed.filter((_, n) => tried[n]?.status === "fulfilled");
      const failed = doomed.length - gone.length;
      // e.g. another person's edit on a team: it stays, and moves up with the folder gone
      if (failed) toast.error(`Could not delete ${failed} ${trash!.noun}${failed === 1 ? "" : "s"}`);
      await deleteFolder(tool, f.id).finally(again);
      if (trash) void trash.changed();
      undoable("folder deleted", async () => {
        // one that cannot come back must not keep the folder and the rest from coming back
        await Promise.allSettled(gone.map((id) => trash!.restore(id)));
        try {
          const back = await makeFolder(tool, f.name, f.parentId);
          await Promise.all([assigned.length ? moveItems(tool, assigned, back.id) : null, ...kids.map((k) => patchFolder(tool, k.id, { parentId: back.id }))]);
        } finally {
          again();
          if (trash) void trash.changed();
        }
      });
    },
    /** Whole folders can be shared by a link in this tool. */
    editable,
    shareable: editable && SHAREABLE_TOOLS.includes(tool),
    /** Turns the folder's link on (kept if it is on) and copies it. */
    share: async (f: ToolFolder) => {
      const token = f.share
        ? Promise.resolve(f.share)
        : shareFolder(tool, f.id).then((on) => {
            set((d) => ({ ...d, folders: d.folders.map((x) => (x.id === f.id ? on : x)) }));
            return on.share!;
          });
      try {
        // a browser may refuse a copy made after waiting on the server, so a new link is handed over as a promise
        if (f.share || typeof ClipboardItem === "undefined") await navigator.clipboard.writeText(sharedFolderUrl(await token));
        else await navigator.clipboard.write([new ClipboardItem({ "text/plain": token.then((t) => new Blob([sharedFolderUrl(t)], { type: "text/plain" })) })]);
        toast.success("Link copied", { description: "Anyone with it can watch the clips in this folder and the folders inside it." });
      } catch {
        toast(sharedFolderUrl(await token), { description: "Copy this link to share the folder." });
      }
    },
    unshare: async (f: ToolFolder) => {
      const yes = await confirmDialog({ title: `Stop sharing “${f.name}”?`, body: "Its link stops working. Sharing again makes a new link.", ok: "Stop sharing", danger: true });
      if (!yes) return;
      set((d) => ({ ...d, folders: d.folders.map((x) => (x.id === f.id ? { ...x, share: undefined } : x)) }));
      await unshareFolder(tool, f.id).finally(again);
    },
    /** `undo` false: no ⌘Z (a clip just made inside a folder). */
    move: async (ids: string[], folderId: string | null, undo = true) => {
      // where each was, for ⌘Z
      const was = new Map<string | null, string[]>();
      for (const id of ids) was.set(folderOf(id), [...(was.get(folderOf(id)) ?? []), id]);
      const put = (moves: [string | null, string[]][]) => {
        set((d) => {
          const next = { ...d.items };
          for (const [to, some] of moves)
            for (const id of some) {
              if (to) next[id] = to;
              else delete next[id];
            }
          return { ...d, items: next };
        });
        return Promise.all(moves.map(([to, some]) => moveItems(tool, some, to))).finally(again);
      };
      await put([[folderId, ids]]);
      if (undo) undoable("moved", () => put([...was]), ids.length);
    },
  };
}
export type ToolFoldersState = ReturnType<typeof useToolFolders>;
