/**
 * Leaf event hook for waking idle library worker lanes without introducing
 * circular module dependencies between `library/worker.ts` and `library/routes.ts` / `watch.ts` / `embed.ts`.
 */
const wakeListeners = new Set<() => void>();

/** Immediately wakes idle worker lane loops instead of waiting for the 30s safety fallback timer. */
export function wakeWorker(): void {
  for (const wake of [...wakeListeners]) wake();
}

/** Registers a listener invoked whenever `wakeWorker()` is called. Returns an unsubscribe function. */
export function onWorkerWake(fn: () => void): () => void {
  wakeListeners.add(fn);
  return () => {
    wakeListeners.delete(fn);
  };
}
