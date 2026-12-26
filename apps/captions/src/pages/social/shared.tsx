import { useCallback, useEffect, useRef, useState } from "react";
import type { SocialHome } from "@contracts/social";

export type Panel = {
  home: SocialHome;
  account: string;
  editable: boolean;
  refresh: () => void;
};
export const input = "min-h-9 min-w-0 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm text-foreground";
export const card = "min-w-0 space-y-3 rounded-xl border bg-card p-4";
export const muted = "text-sm text-muted-foreground";
export const base = "/finals/social/";
export const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const message = (e: unknown) => (e instanceof Error ? e.message : "Could not complete the request.");
export async function social<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch("/api/library/social" + path, {
    signal,
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not complete the request.");
  return data;
}

export function useReport<T>(path: string | null, poll?: number) {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ path: string; data?: T; error?: string; checked?: number }>();
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  useEffect(() => {
    if (path === null) {
      setBusy(false);
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    setBusy(true);
    let timer: ReturnType<typeof setTimeout>;
    const request = version && path.startsWith("/trials?") ? path + "&refresh=1" : path;
    const resume = () => {
      if (!document.hidden) refresh();
    };
    if (poll) document.addEventListener("visibilitychange", resume);
    social<T>(request, undefined, controller.signal)
      .then(
        (data) => {
          if (!controller.signal.aborted) setResult({ path, data, checked: Date.now() });
        },
        (e) => {
          if (!controller.signal.aborted) setResult((old) => ({ ...(old?.path === path && old), path, error: message(e) }));
        },
      )
      .finally(() => {
        if (controller.signal.aborted) return;
        setBusy(false);
        if (poll) timer = setTimeout(resume, poll);
      });
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [path, version, refresh, poll]);
  return { ...(result?.path === path ? result : {}), busy, refresh };
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return {
    busy,
    error,
    run: async <T,>(action: () => Promise<T>, done: (value: T) => void) => {
      setError("");
      setBusy(true);
      try {
        const value = await action();
        if (alive.current) done(value);
      } catch (e) {
        if (alive.current) setError(message(e));
      } finally {
        if (alive.current) setBusy(false);
      }
    },
  };
}

export function Alert({ error }: { error?: string }) {
  return error ? (
    <p role="alert" className="rounded-md bg-red-500/10 p-3 text-sm text-red-600 dark:text-red-300">
      {error}
    </p>
  ) : null;
}
