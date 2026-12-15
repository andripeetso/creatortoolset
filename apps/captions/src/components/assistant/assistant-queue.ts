import { useEffect, useState } from "react";
import { openStore } from "@/lib/idb";
import type { Queued } from "./AssistantDock";
import type { Draft } from "./draft";
import { refKey } from "@/lib/chat-clips";
import { attachmentLimit } from "./draft-inline";

const KEY = "ct-assistant:queue";
const STORE = "pictures";
type Pictures = Record<string, Queued["images"]>;
let writes = Promise.resolve(true);

/** The small queue in localStorage is the source of truth. If pictures won't
 * fit, keep their names and positions there until their bytes are recovered. */
async function pictures(save?: Pictures): Promise<Pictures> {
  const db = await openStore(KEY, STORE);
  if (!db) throw new Error("Storage unavailable");
  try {
    return await new Promise<Pictures>((resolve, reject) => {
      const tx = db.transaction(STORE, save ? "readwrite" : "readonly");
      const store = tx.objectStore(STORE);
      const request = save ? (Object.keys(save).length ? store.put(save, KEY) : store.delete(KEY)) : store.get(KEY);
      tx.oncomplete = () => resolve(save ?? request.result ?? {});
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

let usedStore = false;
export async function loadQueue(): Promise<Queued[]> {
  let saved: Queued[];
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
  } catch {
    return [];
  }
  if (!saved.some((it) => it.missingImages?.length)) return saved;
  usedStore = true;
  await writes;
  const bytes = await pictures().catch((): Pictures => ({}));
  return saved.map((it) => {
    const images = bytes[it.id];
    if (!images || images.length !== it.missingImages?.length || images.some((im, i) => im.name !== it.missingImages![i])) return it;
    return { ...it, images, missingImages: undefined };
  });
}

export function saveQueue(queue: Queued[]): Promise<boolean> {
  const bytes: Pictures = {};
  try {
    if (queue.length) localStorage.setItem(KEY, JSON.stringify(queue));
    else localStorage.removeItem(KEY);
  } catch {
    const small = queue.map((it) => {
      if (!it.images?.length) return it;
      bytes[it.id] = it.images;
      return { ...it, images: undefined, missingImages: it.images.map((im) => im.name) };
    });
    try {
      localStorage.setItem(KEY, JSON.stringify(small));
    } catch {
      return Promise.resolve(false);
    }
  }
  // Serialize writes so an older, slower save can never overwrite a later removal.
  const storing = Object.keys(bytes).length > 0;
  // A temporarily unreadable store may still hold a recoverable picture.
  if (!storing && (!usedStore || queue.some((it) => it.missingImages?.length))) return Promise.resolve(true);
  usedStore = storing;
  writes = writes.then(() => pictures(bytes)).then(() => true, () => !storing);
  return writes;
}

export function useAssistantQueue() {
  const [queue, setQueue] = useState<Queued[]>([]);
  const [ready, setReady] = useState(false);
  const [saved, setSaved] = useState(true);
  useEffect(() => {
    let live = true;
    void loadQueue().then((stored) => {
      if (!live) return;
      setQueue((current) => [...stored, ...current]);
      setReady(true);
    });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    void saveQueue(queue).then((ok) => { if (live) setSaved(ok); });
    return () => { live = false; };
  }, [ready, queue]);
  return { queue, setQueue, ready, saved };
}

/** A failed send or Edit must never truncate a queued message. */
export function fitsDraft(d: Draft, it: Queued) {
  return !attachmentLimit({
    images: [...d.images, ...(it.images ?? [])],
    files: [...d.files, ...(it.files ?? []), ...(it.local ?? [])],
    folders: [...new Set([...d.folders, ...(it.folders ?? [])])],
    pasted: [...d.pasted, ...(it.pasted ?? [])],
    clips: [...new Set([...d.clips, ...(it.clips ?? [])].map((c) => c.versionId))],
    refs: [...new Set([...d.refs, ...(it.refs ?? [])].map(refKey))],
  });
}
