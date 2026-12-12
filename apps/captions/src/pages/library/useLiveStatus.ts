import { useCallback, useEffect, useId, useRef, useState } from "react";
import { onTopic, whenVisible } from "@/lib/sync";

// Detail queries can walk the entire catalog. Coalesce batches, preserve the last
// successful answer during an outage and ignore replies from an older workspace.
export function useLiveStatus<T>(id: string, read: (id: string) => Promise<T>, enabled = true) {
  const [snapshot, set] = useState<{ id: string; data: T | null; error: boolean; updated: number | null }>();
  const next = useRef(0);
  const key = useId();
  const reader = useRef(read);
  useEffect(() => {
    reader.current = read;
  }, [read]);
  const refresh = useCallback(async () => {
    const seq = ++next.current;
    try {
      const data = await reader.current(id);
      if (next.current === seq) set({ id, data, error: false, updated: Date.now() });
    } catch {
      if (next.current === seq) set((prev) => (prev?.id === id ? { ...prev, error: true } : { id, data: null, error: true, updated: null }));
    }
  }, [id]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void refresh();
    const unsubscribe = onTopic(
      "library",
      () => {
        timer ??= setTimeout(() => {
          timer = undefined;
          whenVisible(key, () => {
            if (live) void refresh();
          });
        }, 2500);
      },
      { own: true },
    );
    return () => {
      live = false;
      next.current++;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [enabled, key, refresh]);
  const current = snapshot?.id === id ? snapshot : null;
  return { data: current?.data ?? null, error: !!current?.error, updated: current?.updated ?? null, refresh };
}
