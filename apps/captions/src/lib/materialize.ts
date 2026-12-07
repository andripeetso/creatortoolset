import { bodyOf } from "@/lib/body";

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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function request(url: string, init?: RequestInit): Promise<MaterializeResponse> {
  const res = await fetch(url, init);
  const body = (await bodyOf<MaterializeResponse & { error?: string }>(res)) ?? ({} as MaterializeResponse);
  if (!res.ok) {
    throw new Error(body.error || `Request failed (${res.status})`);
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
  opts?: { onProgress?: (line?: string) => void; signal?: AbortSignal; pollMs?: number },
): Promise<MaterializeResponse> {
  const pollMs = opts?.pollMs ?? 1000;
  const signal = opts?.signal;
  for (;;) {
    if (signal?.aborted) throw abortError(signal);
    const res = await getMaterializeStatus(editId, variant, signal);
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
    await sleep(pollMs, signal);
  }
}
