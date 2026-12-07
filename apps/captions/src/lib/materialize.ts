import { bodyOf } from "@/lib/body";
import { onTopic } from "@/lib/sync";

export type MaterializeTarget =
  | { kind: "draft"; editId: string; variant: string }
  | { kind: "review"; assetId: string; version: number };

export type MaterializeResponse = {
  status: "ready" | "running" | "unmaterialized" | "failed";
  jobId?: number;
  progress?: string | number;
  error?: string;
  editId?: string;
  variant?: string;
  editorHref?: string;
};

class MaterializeRequestError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "MaterializeRequestError";
    this.status = status;
  }
}

export function formatProgress(progress?: string | number): string | undefined {
  if (typeof progress === "number" && Number.isFinite(progress)) {
    return `${Math.max(0, Math.min(100, Math.round(progress * 100)))}%`;
  }
  return typeof progress === "string" && progress.trim() ? progress : undefined;
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "name" in err && (err as { name?: string }).name === "AbortError");
}

function isTransientError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof MaterializeRequestError && typeof err.status === "number") {
    return err.status >= 500 || err.status === 408 || err.status === 429;
  }
  // Network/fetch errors have no HTTP status and are transient.
  return true;
}

function waitOrWake(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      unsubEditor();
      unsubReview();
      signal?.removeEventListener("abort", onAbort);
    };
    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError(signal));
    };
    const timer = setTimeout(done, ms);
    const unsubEditor = onTopic("editor", done, { own: true });
    const unsubReview = onTopic("review", done, { own: true });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function request(url: string, init?: RequestInit): Promise<MaterializeResponse> {
  const res = await fetch(url, init);
  const body = (await bodyOf<MaterializeResponse & { error?: string }>(res)) ?? ({} as MaterializeResponse);
  if (!res.ok) {
    throw new MaterializeRequestError(body.error || `Request failed (${res.status})`, res.status);
  }
  return body;
}

export function startMaterialize(target: MaterializeTarget, signal?: AbortSignal): Promise<MaterializeResponse> {
  const url =
    target.kind === "draft"
      ? `/api/editor/${encodeURIComponent(target.editId)}/drafts/${encodeURIComponent(target.variant)}/materialize`
      : `/api/review/assets/${encodeURIComponent(target.assetId)}/v/${target.version}/materialize`;
  return request(url, { method: "POST", signal });
}

export function getMaterializeStatus(editId: string, variant: string, signal?: AbortSignal): Promise<MaterializeResponse> {
  const url = `/api/editor/${encodeURIComponent(editId)}/drafts/${encodeURIComponent(variant)}/materialize/status`;
  return request(url, { method: "GET", signal });
}

export async function waitForMaterialize(
  editId: string,
  variant: string,
  opts?: { onProgress?: (line?: string) => void; signal?: AbortSignal; pollMs?: number; maxRetries?: number },
): Promise<MaterializeResponse> {
  const pollMs = opts?.pollMs ?? 1000;
  const maxRetries = opts?.maxRetries ?? 3;
  const signal = opts?.signal;
  let consecutiveErrors = 0;
  for (;;) {
    if (signal?.aborted) throw abortError(signal);
    let res: MaterializeResponse;
    try {
      res = await getMaterializeStatus(editId, variant, signal);
      consecutiveErrors = 0;
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw abortError(signal);
      if (!isTransientError(err) || consecutiveErrors >= maxRetries) throw err;
      consecutiveErrors += 1;
      await waitOrWake(pollMs, signal);
      continue;
    }
    if (signal?.aborted) throw abortError(signal);
    opts?.onProgress?.(formatProgress(res.progress));
    if (res.status === "ready" || res.status === "failed") return res;
    if (res.status === "unmaterialized") {
      return {
        ...res,
        status: "failed",
        error: res.error || "Preparation was cancelled. Please try again.",
      };
    }
    await waitOrWake(pollMs, signal);
  }
}
