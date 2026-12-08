import { choice, noul, TypeSafeClient } from "@typesafe-ai/sdk";
import { recordService } from "./service-usage";

/**
 * TypeSafe Jev: a fast judge for closed questions over text — pick one of
 * a list (choice) or yes/no as a probability (noul). Many questions over
 * the same text go in one request. Jev never writes; the chat models do.
 *
 * Every feature that uses it keeps its old behaviour when the asker has no
 * key (my-keys.ts keyFor) or a request fails, so Jev only ever improves a result.
 */

export { choice, noul };

export const MAX_JEV_CLIENTS = 64;
const clients = new Map<string, TypeSafeClient>();

/** Returns a cached TypeSafeClient for `apiKey`, promoting hits and evicting least-recently-used keys past `max`. */
export const jevClient = (
  apiKey: string,
  max = MAX_JEV_CLIENTS,
  make: (key: string) => TypeSafeClient = (key) => new TypeSafeClient({ apiKey: key }),
): TypeSafeClient => {
  const limit = Math.max(1, max);
  const existing = clients.get(apiKey);
  if (existing) {
    clients.delete(apiKey);
    clients.set(apiKey, existing);
    return existing;
  }
  const c = make(apiKey);
  clients.set(apiKey, c);
  while (clients.size > limit) {
    const oldest = clients.keys().next().value;
    if (oldest === undefined) break;
    clients.delete(oldest);
  }
  return c;
};

/** Clears cached Jev clients (for tests). */
export const clearJevClients = () => {
  clients.clear();
};

type Question = ReturnType<typeof choice> | ReturnType<typeof noul>;

export interface Answer {
  /** choice: the picked label. */
  choice?: string;
  /** choice: the model's confidence in that label. */
  confidence?: number;
  /** noul: probability of yes, 0–1. */
  noul?: number;
}

/** One request on `key` (the asker's, from keyFor): shared state, named questions, answers by name. */
export async function ask(
  key: string,
  state: Record<string, unknown> | string,
  questions: Record<string, Question>,
  signal?: AbortSignal,
  /** what it is for, in the key's usage (Settings → API keys) */
  label = "Content Analyzer",
): Promise<Record<string, Answer>> {
  if (!key) throw new Error("No TypeSafe Jev key");
  const result = await jevClient(key).systemOne(
    { state: state as never, questions },
    { signal, timeout: 30_000 },
  );
  void recordService({ service: "TYPESAFE_API_KEY", key, label, units: 1, unit: "requests" });
  return result.answers as unknown as Record<string, Answer>;
}

/** Probability of yes, 0 when the answer is missing. */
export const yes = (a: Answer | undefined): number =>
  typeof a?.noul === "number" ? Math.max(0, Math.min(1, a.noul)) : 0;
