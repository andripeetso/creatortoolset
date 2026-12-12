import { useCallback, useEffect, useId, useRef, useState } from "react";
import { onTopic, whenVisible } from "@/lib/sync";

// Detail queries can walk the entire catalog. Keep one read in flight and one
// pending refresh. A busy library still gets every completed snapshot.
export function useLiveStatus<T>(id: string, read: (id: string) => Promise<T>, enabled = true) {
  const [snapshot, set] = useState<{ id: string; data: T | null; error: boolean; updated: number | null }>();
  const key = useId();
  const reader = useRef(read);
  const active = useRef<{ id: string; run: () => Promise<void> } | null>(null);
  useEffect(() => {
    reader.current = read;
  }, [read]);
  const refresh = useCallback(async () => {
    if (active.current?.id === id) await active.current.run();
  }, [id]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let pending = false;
    let running: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const data = await reader.current(id);
        if (live) set({ id, data, error: false, updated: Date.now() });
      } catch {
        if (live) set((prev) => (prev?.id === id ? { ...prev, error: true } : { id, data: null, error: true, updated: null }));
      }
    };
    const run = (): Promise<void> => {
      if (running) {
        pending = true;
        return running;
      }
      pending = false;
      running = load().finally(() => {
        running = undefined;
        if (live && pending) void run();
      });
      return running;
    };
    active.current = { id, run };
    void run();
    const unsubscribe = onTopic(
      "library",
      () => {
        timer ??= setTimeout(() => {
          timer = undefined;
          whenVisible(key, () => {
            if (live) void run();
          });
        }, 2500);
      },
      { own: true },
    );
    return () => {
      live = false;
      active.current = null;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [enabled, id, key]);
  const current = snapshot?.id === id ? snapshot : null;
  return { data: current?.data ?? null, error: !!current?.error, updated: current?.updated ?? null, refresh };
}
