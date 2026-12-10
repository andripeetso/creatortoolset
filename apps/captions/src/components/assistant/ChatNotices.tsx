import { AlertCircle, ArrowLeftRight, ArrowRight, X } from "lucide-react";
import type { AssistantMessage, AssistantMessageAi, AssistantView } from "@contracts/assistant";
import type { ProvidersView, Selection } from "@contracts/providers";
import { LinkedText } from "@/components/ReplyText";
import { ProviderLogo } from "@/components/settings/ProviderLogos";
import { activeSet, modelDisplayName, modelInfoOf, useProviders } from "@/lib/providers";
import { cn } from "@/lib/utils";
import { whenSaid } from "@/lib/when-said";

const ON_MAC_PREFIX = /^([^:\n]{2,32}) on the Mac:\s*/i;
const PROVIDER_LABEL_PREFIX = /^(Claude Code|Claude|Codex|Gemini CLI|Gemini|Grok|OpenCode|Cursor|Antigravity|Pi|Muse Code):\s*/i;
const PROVIDER_MENTION = /\b(Claude|Codex|Gemini|Grok|OpenCode|Cursor|Antigravity|Muse Code|API Error|rate_limit|subscription)\b/i;

/** Strips redundant provider prefixes ("Claude on the Mac: Claude: …") and picks a clear box title. */
export function formatChatError(raw: string, providerReply = false): { title: string; body: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { title: providerReply ? "Provider error" : "Error", body: "Reply failed" };
  let rest = trimmed;
  let hasProviderPrefix = false;
  const macMatch = ON_MAC_PREFIX.exec(rest);
  if (macMatch) {
    hasProviderPrefix = true;
    rest = rest.slice(macMatch[0].length);
  }
  const labelMatch = PROVIDER_LABEL_PREFIX.exec(rest);
  if (labelMatch) {
    hasProviderPrefix = true;
    rest = rest.slice(labelMatch[0].length);
  }
  const body = rest.trim() || trimmed;
  const title = hasProviderPrefix || providerReply || PROVIDER_MENTION.test(trimmed) ? "Provider error" : "Error";
  return { title, body };
}

/** Boxed error notice for failed replies and transient chat errors. */
export function ErrorBox({
  text,
  at,
  providerReply = false,
  className,
  onDismiss,
}: {
  text: string;
  at?: number;
  providerReply?: boolean;
  className?: string;
  onDismiss?: () => void;
}) {
  const { title, body } = formatChatError(text, providerReply);
  return (
    <div
      role="alert"
      className={cn(
        "rounded-xl border border-destructive/25 bg-destructive/[0.06] px-3.5 py-2.5 text-sm dark:border-destructive/30 dark:bg-destructive/10",
        className,
      )}
    >
      <div className="flex items-center gap-2">
        <AlertCircle className="size-4 shrink-0 text-destructive" aria-hidden />
        <span className="text-[13px] font-medium text-destructive">{title}</span>
        {at !== undefined && (
          <span
            className="ml-auto text-xs text-muted-foreground tabular-nums"
            title={new Date(at).toLocaleString([], { dateStyle: "full", timeStyle: "short" })}
          >
            {whenSaid(at)}
          </span>
        )}
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss error"
            className={cn(
              "shrink-0 rounded p-0.5 text-destructive/70 transition-colors hover:bg-destructive/10 hover:text-destructive",
              at === undefined && "ml-auto",
            )}
          >
            <X className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
      <p className="mt-1 pl-6 text-[13px] leading-relaxed whitespace-pre-line [overflow-wrap:anywhere] text-foreground/85">
        <LinkedText
          text={body}
          linkClass="text-[var(--tint)] underline decoration-current/40 underline-offset-2 hover:decoration-current"
        />
      </p>
    </div>
  );
}

export interface ModelSwap {
  from: AssistantMessageAi;
  to: AssistantMessageAi;
}

/** True when two turns use a different AI provider instance or model. */
export function isModelSwap(a: AssistantMessageAi | undefined, b: AssistantMessageAi | undefined): boolean {
  if (!a || !b) return false;
  return a.instance !== b.instance || (a.model !== b.model && (!!a.model || !!b.model));
}

/** Resolves a picker Selection into the same shape stored on AssistantMessage.ai. */
export function messageAiOf(sel: Selection | undefined, providersView: ProvidersView | null | undefined): AssistantMessageAi | undefined {
  if (!sel) return undefined;
  const set = providersView && activeSet(providersView);
  const inst = set?.settings.instances.find((i) => i.id === sel.instance);
  return {
    instance: sel.instance,
    driver: inst?.driver ?? sel.instance,
    model: sel.model,
    ...(inst?.name ? { name: inst.name } : {}),
  };
}

/**
 * Finds inline model swaps across a chat's messages, keyed by the message index right before which each divider renders
 * (right before the user turn that went to the new model, or before the assistant reply when no user message precedes it).
 */
export function modelSwapsOf(messages: AssistantMessage[]): { swaps: Map<number, ModelSwap>; lastAi?: AssistantMessageAi } {
  const swaps = new Map<number, ModelSwap>();
  let lastAi: AssistantMessageAi | undefined;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "assistant" || !m.ai) continue;
    if (lastAi && isModelSwap(lastAi, m.ai)) {
      const insertAt = i > 0 && messages[i - 1]!.role === "user" ? i - 1 : i;
      swaps.set(insertAt, { from: lastAi, to: m.ai });
    }
    lastAi = m.ai;
  }
  return { swaps, lastAi };
}

function modelLabel(ai: AssistantMessageAi, providersView: ProvidersView | null | undefined): { short: string; instanceName?: string } {
  const set = providersView && activeSet(providersView);
  const inst = set?.settings.instances.find((i) => i.id === ai.instance);
  const info = inst && ai.model ? modelInfoOf(providersView!, inst).find((m) => m.id === ai.model) : undefined;
  const instanceName = inst?.name ?? ai.name;
  const short = ai.model ? modelDisplayName(ai.model, info).replace(/^Claude /, "") : (instanceName ?? ai.driver);
  return { short, instanceName };
}

/** Centered hairline divider marking a model swap or cross-provider context handoff. */
export function ModelSwapDivider({
  from,
  to,
  pending = false,
  providersView,
  className,
}: {
  from: AssistantMessageAi;
  to: AssistantMessageAi;
  pending?: boolean;
  providersView?: ProvidersView | null;
  className?: string;
}) {
  const handoff = from.instance !== to.instance;
  const label = handoff ? (pending ? "Context handoff pending" : "Context handoff") : pending ? "Model swap pending" : "Model swap";
  const a = modelLabel(from, providersView);
  const b = modelLabel(to, providersView);
  const disambiguate = handoff && a.short === b.short && a.instanceName && b.instanceName && a.instanceName !== b.instanceName;
  const fromText = disambiguate ? `${a.instanceName} · ${a.short}` : a.short;
  const toText = disambiguate ? `${b.instanceName} · ${b.short}` : b.short;

  return (
    <div
      role="separator"
      aria-label={`${label}: ${fromText} to ${toText}`}
      className={cn("my-1 flex items-center gap-3 text-xs text-muted-foreground select-none", className)}
    >
      <span className="h-px flex-1 bg-border/70" aria-hidden />
      <span className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-[11px]">
        <ArrowLeftRight className="size-3 shrink-0 opacity-70" aria-hidden />
        <span>{label}</span>
        <span className="inline-flex items-center gap-1 text-foreground/75">
          <ProviderLogo driver={from.driver} className="size-3.5" />
          <span>{fromText}</span>
        </span>
        <ArrowRight className="size-3 shrink-0 opacity-60" aria-hidden />
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <ProviderLogo driver={to.driver} className="size-3.5" />
          <span>{toText}</span>
        </span>
      </span>
      <span className="h-px flex-1 bg-border/70" aria-hidden />
    </div>
  );
}

/** Committed inline swap divider that enriches model names from the live providers cache when available. */
export function CommittedModelSwap({ from, to }: { from: AssistantMessageAi; to: AssistantMessageAi }) {
  const providersView = useProviders().data;
  return <ModelSwapDivider from={from} to={to} providersView={providersView} />;
}

/** Pending swap divider at the end of a chat when the picker's model differs from the chat's last reply. */
export function PendingModelSwap({
  view,
  picked,
  lastAi,
}: {
  view: AssistantView;
  picked?: Selection | null;
  lastAi?: AssistantMessageAi;
}) {
  const providersView = useProviders().data;
  if (view.provider === "none" || !view.messages.some((m) => m.role === "assistant")) return null;
  const from = lastAi ?? messageAiOf(view.ai ?? view.defaultAi, providersView);
  const selected = picked !== undefined ? (picked ?? undefined) : view.ai;
  const to = messageAiOf(selected ?? view.defaultAi, providersView);
  if (!isModelSwap(from, to)) return null;
  return <ModelSwapDivider from={from!} to={to!} pending providersView={providersView} />;
}
