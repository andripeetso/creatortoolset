import { creditBack } from "./credits";
import {
  AiProviderError,
  aiFor,
  aiScope,
  anyAiConfigured,
  anthropicMaxTokens,
  anthropicParams,
  apiUsage,
  classifyHttpError,
  completeWithFallback,
  contentFromAnthropic,
  chosenKey,
  onApiKey,
  parseAnswer,
  readBody,
  requestSignal,
  serverAnswer,
  wrapFetchError,
} from "./ai-complete";
import type { Effort, JobId, Selection } from "../contracts/providers";
import { recordService } from "./lib/service-usage";
import { recordUsage } from "./lib/mac-claude";
import { addSpend } from "./lib/workspaces";
import { onComputer } from "./work/on-computer";

/**
 * Reading pictures (the Analyzer's slides and video frames) on the Analyzer's AI provider: the pictures go to
 * the Mac as files in the run's folder, which the provider reads in order. Without a provider they go to the Anthropic API
 * key aiFor picked (the account's own). A local model (local-model.ts) is never sent pictures.
 */

export interface VisionImage {
  /** JPEG bytes, base64 without the data: prefix. */
  jpegBase64: string;
}

type Who = Parameters<typeof aiFor>[0];

export const anyVisionConfigured = (who: Who) => anyAiConfigured(who);

/** One answer about these pictures; `provider` names who read them (the provider instance, or "anthropic"). */
export async function completeVisionWithFallback<T>(
  system: string,
  userText: string,
  images: VisionImage[],
  cancelSignal: AbortSignal | undefined,
  parse: (text: string) => T,
  who: Who,
  /**
   * `label`: what the usage tally counts it as. `background`: nobody waits on it, so it queues behind what a person does.
   * `preferKey`: the account's own Anthropic key first, where the person switched this job to it (chosenKey: bulk work, many at once, where a provider runs two).
   * `job`: whose provider answers (the Analyzer's unless said: the AI Editor's cards run as "editor").
   * `ai`: an explicit model selection (e.g. from a chat or edit), overriding preferKey and default job routing.
   */
  opts: { label?: string; background?: boolean; preferKey?: boolean; job?: JobId; ai?: Selection; maxEffort?: Effort } = {},
): Promise<{ value: T; provider: string }> {
  if (!images.length) throw new AiProviderError("No image to analyze", "FAILED", false);
  // on a computer: the server reads the pictures on the job's own route (work/serve.ts); the answer is parsed here
  if (onComputer.on) {
    const r = await serverAnswer({
      system,
      user: userText,
      images,
      job: opts.job ?? "analyzer",
      label: opts.label,
      ...(opts.background ? { background: true } : {}),
      ...(opts.preferKey ? { preferKey: true } : {}),
      ...(opts.maxEffort ? { maxEffort: opts.maxEffort } : {}),
    });
    return { value: parseAnswer(r.mac ? "mac" : "anthropic", r.text, parse), provider: r.provider };
  }
  const label = opts.label ?? "Image reading";
  const name = typeof who === "string" ? who : who?.username;
  const job = opts.job ?? "analyzer";
  const own = opts.ai ?? aiScope.getStore();
  const apiCeiling = opts.maxEffort ?? (job === "editor" ? "high" : undefined);
  const picked =
    (!own && opts.preferKey && name && chosenKey(name, job, label, apiCeiling)) ||
    aiFor(who, job, label, own, opts.maxEffort ? { maxEffort: opts.maxEffort } : undefined);
  // a local model answers text only: pictures go to the account's own Anthropic key when it has one, never to the local address
  const route = picked.localModel
    ? (name && onApiKey(name, job, label, apiCeiling)) || { only: [], off: "A local model answers text only. To read pictures, connect your AI in Settings → Providers or add your Anthropic key in Settings → API keys" }
    : picked;
  if (route.off) throw new AiProviderError(route.off, "FAILED", false);
  if (route.only?.includes("mac")) {
    const files = Object.fromEntries(images.map((im, i) => [`attached/${i + 1}.jpg`, `base64:${im.jpegBase64}`]));
    let winner = route.mac?.provider?.instance ?? "mac";
    const value = await completeWithFallback(
      system,
      `${userText}\n\nThe pictures, in order: ${Object.keys(files).join(", ")}. Read each one before you answer.`,
      cancelSignal,
      parse,
      { ...route, onProvider: (id) => (winner = id), mac: { ...route.mac, files, ...(opts.background ? { background: true } : {}) } },
    );
    return { value, provider: winner };
  }
  return { value: parse(await completeAnthropic(system, userText, images, cancelSignal, route.apiKey ?? "", route.model, route.effort, route.bill, label)), provider: "anthropic" };
}

async function completeAnthropic(
  system: string,
  userText: string,
  images: VisionImage[],
  cancelSignal: AbortSignal | undefined,
  apiKey: string,
  model: string | undefined,
  effort: Parameters<typeof anthropicParams>[0],
  bill?: string,
  label = "Image reading",
): Promise<string> {
  const base = (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
  const params = anthropicParams(effort, model);
  let resp: Response;
  try {
    resp = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: JSON.stringify({
        ...params,
        // thinking counts toward max_tokens on Claude Opus 5.5: the same room as a text answer at this effort
        max_tokens: anthropicMaxTokens(params.output_config.effort, false),
        system,
        messages: [
          {
            role: "user",
            content: [
              ...images.map((img) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: img.jpegBase64 } })),
              { type: "text", text: userText },
            ],
          },
        ],
      }),
      signal: requestSignal(cancelSignal),
    });
  } catch (e: unknown) {
    wrapFetchError(e, cancelSignal);
  }
  const body = await readBody(resp);
  if (!resp.ok) throw classifyHttpError(resp.status, body, "Anthropic", apiKey);
  creditBack("ANTHROPIC_API_KEY", apiKey);
  // tallied like the other API answers: tokens and API-equivalent cost, under its own label
  return contentFromAnthropic(body, (u) => {
    const usage = apiUsage(u, params.model);
    void recordUsage(`${label} (API)`, usage);
    void recordService({ service: "ANTHROPIC_API_KEY", key: apiKey, actor: bill, label, units: usage.tokens, unit: "tokens", costUsd: usage.costUsd, ...(bill ? { whose: "team" as const } : {}) });
    if (bill) addSpend(bill, usage.costUsd);
  });
}
