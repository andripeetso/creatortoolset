import type { AnimationDetailView, AnimationEngine, AnimationListView, AnimationMode } from "@contracts/animator";
import { bodyOf } from "@/lib/body";

/** Client API calls for the standalone Animator (`/api/animator`). */

export const ANIMATOR_STYLES_BASE = "/api/animator/styles";

async function send<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = (await bodyOf(r)) as T & { error?: string };
  if (!r.ok) throw new Error(out.error ?? `Request failed (${r.status})`);
  return out;
}

export interface CreateAnimationInput {
  engine?: AnimationEngine;
  name?: string;
  text?: string;
  note?: string;
  styleId?: string;
  width?: number;
  height?: number;
  fps?: number;
  seconds?: number;
  mode?: AnimationMode;
  script?: string;
  customScript?: boolean;
  build?: boolean;
}

export interface UpdateAnimationInput {
  engine?: AnimationEngine;
  name?: string;
  text?: string;
  note?: string;
  styleId?: string | null;
  width?: number;
  height?: number;
  fps?: number;
  seconds?: number;
  mode?: AnimationMode;
  script?: string;
  customScript?: boolean;
}

export const listAnimations = () => send<AnimationListView>("/api/animator");
export const createAnimation = (body: CreateAnimationInput = {}) => send<AnimationDetailView>("/api/animator", "POST", body);
export const getAnimation = (id: string) => send<AnimationDetailView>(`/api/animator/${id}`);
export const updateAnimation = (id: string, body: UpdateAnimationInput) => send<AnimationDetailView>(`/api/animator/${id}`, "PATCH", body);
export const deleteAnimation = (id: string) => send<{ ok: true }>(`/api/animator/${id}`, "DELETE");
export const drawAnimation = (id: string, body: { mode?: "ai" | "script"; script?: string; fix?: boolean } = {}) =>
  send<AnimationDetailView>(`/api/animator/${id}/draw`, "POST", body);
export const stopAnimation = (id: string) => send<AnimationDetailView>(`/api/animator/${id}/stop`, "POST");
export const likeAnimation = (id: string, styleId?: string) =>
  send<AnimationDetailView>(`/api/animator/${id}/like`, "POST", styleId ? { styleId } : {});

/* ---- Layered animation calls ---- */

export const buildAnimation = (
  id: string,
  body: { script?: string; modifyExisting?: boolean; preview?: boolean; times?: number[] } = {},
) => send<AnimationDetailView & { output?: string; durationMs?: number }>(`/api/animator/${id}/build`, "POST", body);

export const patchAnimation = (
  id: string,
  body: {
    edits?: Array<{ layer: string; prop: string; value?: unknown; time?: number; expression?: string }>;
    commands?: Array<{ command: string; params?: Record<string, unknown> }>;
    script?: string;
    preview?: boolean;
  },
) => send<AnimationDetailView & { applied?: string[]; durationMs?: number }>(`/api/animator/${id}/patch`, "POST", body);

export const previewAnimation = (
  id: string,
  body: { times?: number[]; maxSide?: number; transparent?: boolean } = {},
) => send<AnimationDetailView & { durationMs?: number }>(`/api/animator/${id}/preview`, "POST", body);

export const renderAnimation = (id: string, body: { mode?: AnimationMode } = {}) =>
  send<AnimationDetailView & { bytes?: number; durationMs?: number }>(`/api/animator/${id}/render`, "POST", body);

export const openAnimationInEditor = (id: string) =>
  send<AnimationDetailView & { launched: boolean; watching: boolean; message: string }>(`/api/animator/${id}/open`, "POST", {});

export const animationClipUrl = (id: string, rev: number, download = false) =>
  `/api/animator/${id}/clip?rev=${rev}${download ? "&download=1" : ""}`;
export const animationStillUrl = (id: string, which: "first" | "middle" | "last", rev: number) =>
  `/api/animator/${id}/still/${which}?rev=${rev}`;
export const animationPreviewUrl = (id: string, rev: number) => `/api/animator/${id}/preview.jpg?rev=${rev}`;
export const animationProjectUrl = (id: string) => `/api/animator/${id}/project`;

export const STARTER_SCRIPT = `function kitFrame(t, card) {
  const stage = document.getElementById("stage");
  const p = Math.min(1, t / 0.45);
  const ease = 1 - Math.pow(1 - p, 3);
  const fadeOut = t > card.seconds - 0.3 ? Math.max(0, (card.seconds - t) / 0.3) : 1;
  const bg = card.mode === "overlay" ? "transparent" : "#0b0b0f";
  stage.style.cssText = "width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:8%;box-sizing:border-box;background:" + bg + ";font-family:-apple-system,BlinkMacSystemFont,sans-serif;";
  stage.innerHTML = "";
  const box = document.createElement("div");
  box.textContent = card.text || "Your title here";
  box.style.cssText =
    "color:#fff;font-weight:800;text-align:center;line-height:1.1;" +
    "font-size:" + Math.round(Math.min(card.width, card.height) * 0.085) + "px;" +
    "padding:28px 42px;border-radius:24px;" +
    (card.mode === "overlay" ? "background:rgba(15,15,22,0.86);box-shadow:0 20px 50px rgba(0,0,0,0.45);" : "") +
    "opacity:" + (ease * fadeOut).toFixed(3) + ";" +
    "transform:translateY(" + Math.round((1 - ease) * 36) + "px) scale(" + (0.94 + ease * 0.06).toFixed(3) + ");";
  stage.appendChild(box);
}
`;
