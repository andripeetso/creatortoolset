import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SocialHome } from "@contracts/social";
export { Alert } from "./Alert";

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
export function social<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return requestSocial(path, JSON.stringify(body), signal);
}
async function requestSocial<T>(path: string, body?: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch("/api/library/social" + path, {
    signal,
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not complete the request.");
  return data;
}

export function useReport<T>(path: string | null, poll?: number, body?: object) {
  const payload = JSON.stringify(body);
  const query = useMemo(() => ({ path, payload }), [path, payload]);
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ query: typeof query; version: number; data?: T; error?: string; checked?: number }>();
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  useEffect(() => {
    const { path, payload } = query;
    if (path === null) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const request = version && path.startsWith("/trials?") ? path + "&refresh=1" : path;
    const resume = () => {
      if (!document.hidden) refresh();
    };
    if (poll) document.addEventListener("visibilitychange", resume);
    requestSocial<T>(request, payload, controller.signal)
      .then(
        (data) => {
          if (!controller.signal.aborted) setResult({ query, version, data, checked: Date.now() });
        },
        (e) => {
          if (!controller.signal.aborted) setResult((old) => ({ ...(old?.query === query && old), query, version, error: message(e) }));
        },
      )
      .finally(() => {
        if (controller.signal.aborted) return;
        if (poll) timer = setTimeout(resume, poll);
      });
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [query, version, refresh, poll]);
  const current = result?.query === query ? result : undefined;
  return {
    data: current?.data,
    error: current?.error,
    checked: current?.checked,
    busy: path !== null && current?.version !== version,
    refresh,
  };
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
    run: async <T>(action: () => Promise<T>, done: (value: T) => void) => {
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
