import { onLeave } from "../lib/sync";
import { libraryDb } from "./db";

// An idle reader holds one request with no disk work. A second server process
// (during a rolling restart) sees the same cursor even if it missed the signal.
const listeners = new Map<string, Set<() => void>>();

export function scanCursor(computer: string): number {
  const row = libraryDb().prepare("SELECT cursor FROM scan_notices WHERE computer=?").get(computer) as { cursor: number } | undefined;
  return row?.cursor ?? 0;
}

export function notifyReader(computer: string) {
  libraryDb().prepare(`INSERT INTO scan_notices(computer,cursor) VALUES (?,1)
    ON CONFLICT(computer) DO UPDATE SET cursor=cursor+1`).run(computer);
  for (const notify of listeners.get(computer) ?? []) notify();
}

export function waitForScan(computer: string, after: number, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const set = listeners.get(computer) ?? new Set();
    listeners.set(computer, set);
    let unsubscribe = () => {};
    const finish = (changed: boolean) => {
      clearInterval(check);
      clearTimeout(timeout);
      signal.removeEventListener("abort", end);
      unsubscribe();
      set.delete(wake);
      if (!set.size) listeners.delete(computer);
      resolve(changed);
    };
    const wake = () => finish(true);
    const end = () => finish(false);
    const changed = () => { if (scanCursor(computer) !== after) wake(); };
    const check = setInterval(changed, 3000);
    const timeout = setTimeout(end, 25000);
    set.add(wake);
    signal.addEventListener("abort", end, { once: true });
    unsubscribe = onLeave(end);
    if (signal.aborted) end();
    else changed();
  });
}
