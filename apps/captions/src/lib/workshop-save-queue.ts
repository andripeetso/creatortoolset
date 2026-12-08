/**
 * Per-piece sequential save queue: concurrent saves for the same document run one at a time,
 * so each save waits for the previous save to finish and advance its `base` before sending.
 * Saves for different pieces run independently.
 */
export interface PieceSaveQueue<TBase = unknown> {
  /**
   * Enqueues `run` behind any in-flight or queued save for `docId`.
   * When `initialBase` is provided and no base is currently tracked for `docId`, it seeds the base
   * passed to `run` until all queued saves for `docId` finish. Call `advanceBase` inside `run`
   * after a successful save to chain its revision to any save queued behind it.
   */
  enqueue(
    docId: string,
    run: (base: TBase | undefined, advanceBase: (next: TBase) => void) => Promise<boolean>,
    initialBase?: TBase,
  ): Promise<boolean>;
  /** Number of queued + in-flight saves for `docId`. */
  pendingCount(docId: string): number;
  /** Total queued + in-flight saves across all pieces. */
  totalPending(): number;
  /** Resolves once all currently queued saves for `docId` (or all pieces) have settled. */
  whenIdle(docId?: string): Promise<boolean>;
}

export function createPieceSaveQueue<TBase = unknown>(): PieceSaveQueue<TBase> {
  const tails = new Map<string, Promise<boolean>>();
  const counts = new Map<string, number>();
  const bases = new Map<string, TBase>();

  const enqueue = (
    docId: string,
    run: (base: TBase | undefined, advanceBase: (next: TBase) => void) => Promise<boolean>,
    initialBase?: TBase,
  ): Promise<boolean> => {
    const prevCount = counts.get(docId) ?? 0;
    counts.set(docId, prevCount + 1);
    if (prevCount === 0 && initialBase !== undefined) bases.set(docId, initialBase);
    const invoke = () =>
      run(bases.get(docId), (nextBase) => {
        bases.set(docId, nextBase);
      });
    const prev = tails.get(docId);
    const started = prev
      ? prev.catch(() => false).then(invoke)
      : new Promise<boolean>((resolve, reject) => {
          try {
            invoke().then(resolve, reject);
          } catch (e) {
            reject(e);
          }
        });
    const next = started.finally(() => {
      const left = (counts.get(docId) ?? 1) - 1;
      if (left <= 0) {
        counts.delete(docId);
        bases.delete(docId);
      } else {
        counts.set(docId, left);
      }
      if (tails.get(docId) === next) tails.delete(docId);
    });
    tails.set(docId, next);
    return next;
  };

  const pendingCount = (docId: string): number => counts.get(docId) ?? 0;

  const totalPending = (): number => {
    let total = 0;
    for (const n of counts.values()) total += n;
    return total;
  };

  const whenIdle = async (docId?: string): Promise<boolean> => {
    let ok = true;
    if (docId !== undefined) {
      while (tails.has(docId)) {
        const tail = tails.get(docId)!;
        const res = await tail.catch(() => false);
        if (!res) ok = false;
      }
      return ok;
    }
    while (tails.size > 0) {
      const active = [...tails.values()];
      const results = await Promise.all(active.map((p) => p.catch(() => false)));
      if (!results.every(Boolean)) ok = false;
    }
    return ok;
  };

  return { enqueue, pendingCount, totalPending, whenIdle };
}
