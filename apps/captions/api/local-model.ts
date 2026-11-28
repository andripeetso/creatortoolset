import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type { AuthVars } from "./auth";
import { env, isCloud } from "./lib/env";
import { findUser, LOCAL_USER, USERNAME_RE } from "./users";
import type { LocalModel } from "../contracts/service-keys";

/**
 * Settings → API keys → Local model (contracts/service-keys.ts): a model the person runs themselves, by the address
 * its server answers at and the model's name there. Each account's: $DATA_DIR/local-model/<username>.json. The app
 * downloads nothing, looks at no hardware and names no model: both values are what the person typed.
 *
 * The server itself sends requests to that address, so only an install's own admin has one. On a hosted server the
 * address would point into the server's network, not at the person's computer: there the routes refuse and a saved
 * file is not read. ai-complete.ts (aiFor) asks localModelOf at every call.
 */

const fileOf = (username: string) => {
  const u = username.toLowerCase();
  return USERNAME_RE.test(u) ? path.join(env.dataDir, "local-model", `${u}.json`) : null;
};

/** An install's own admin, or the one account of an install with no sign-in. Never on a hosted server. */
const mayHave = (username: string) =>
  !isCloud() && (findUser(username)?.role === "admin" || (!env.appSecret && username === LOCAL_USER.username));

/**
 * A typed address as the requests use it: http or https, with no sign-in part and no query. "localhost:11434" gets
 * http:// in front; a trailing slash or /v1 is dropped (the requests add /v1/messages and /v1/models themselves).
 */
export function addressOf(typed: unknown): string | null {
  if (typeof typed !== "string" || !typed.trim() || typed.length > 300) return null;
  const t = typed.trim();
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`); // another scheme stays what it is, and is refused below
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash) return null;
  return (u.origin + u.pathname).replace(/\/+$/, "").replace(/\/v1$/, "");
}

/**
 * The fewest tokens a request's text can be, whatever the model. A model server whose context is shorter than the
 * prompt cuts it and answers as if nothing happened; the count of tokens it says it read is the one sign in the answer.
 * A count under this number means it read only part.
 *
 * Two floors, the higher one counts: nine tokens for every ten words, and one token for every 7 characters (every 3
 * for Chinese, Japanese and Korean characters). A run of spaces, or of any one character, counts once.
 *
 * Measured on two models of one server (local-model.test.ts keeps the numbers). Whole requests: speech with no
 * punctuation is 1.005 tokens a word, English prose 1.3, text full of digits 4; English is 4 to 4.5 characters a token,
 * digits and Chinese 1.5, a rule of 2,000 dashes 35. A cut request kept half the server's context. So prose is caught
 * the moment it is cut, and text that is many tokens a word (digits, tables, one word to a line) only once it is two
 * to three times the context: half its tokens are still more than its words. No count closes that gap without
 * failing whole requests of plain speech.
 */
export function fewestTokens(text: string): number {
  const t = text.replace(/\s+/g, " ").replace(/(\S)\1{2,}/gu, "$1").trim();
  if (!t) return 0;
  const dense = t.match(/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/gu)?.length ?? 0;
  return Math.floor(Math.max(t.split(" ").length * 0.9, (t.length - dense) / 7 + dense / 3));
}

/**
 * Asks the model server, before the real request, whether the whole request fits the model's context. Some model
 * servers also answer at /api/chat, and told there not to cut (truncate: false) they refuse a request longer than the
 * context and give both numbers, where the Messages route cuts it and answers as if nothing happened. The same system
 * and user text, thinking off, one token of answer, no key. The request that follows reuses what was read here, so the
 * prompt is read once (measured: 0.2 to 0.3 seconds for a request that fills the context).
 *
 * Returns why it does not fit, or null: it fits, or this server has no such route (404) or answered anything else.
 * The count of tokens read is the only check then (fewestTokens).
 */
const MIN_CONTEXT_LENGTH = 1024;
const MAX_CONTEXT_LENGTH = 1_048_576;

function contextLengthOf(v: unknown): number | undefined | null {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : Number.NaN;
  if (!Number.isInteger(n) || n < MIN_CONTEXT_LENGTH || n > MAX_CONTEXT_LENGTH) return null;
  return n;
}

export async function tooLongFor(local: LocalModel, system: string, user: string, signal: AbortSignal): Promise<string | null> {
  const options: Record<string, number> = { num_predict: 1 };
  if (local.contextLength) options.num_ctx = local.contextLength;
  const r = await fetch(`${local.url}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: local.model, stream: false, think: Boolean(local.thinking), truncate: false, options, messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
    signal,
  });
  const said = ((await r.json().catch(() => null)) as { error?: unknown } | null)?.error;
  if (r.status !== 400 || typeof said !== "string" || !/exceeds.*context/i.test(said)) return null;
  const n = /(\d+) tokens\D+(\d+) tokens/.exec(said);
  return n ? `it is ${n[1]} tokens and the model's context holds ${n[2]}` : said.slice(0, 200);
}

const cache = new Map<string, LocalModel | null>();

function saved(username: string): LocalModel | null {
  const hit = cache.get(username);
  if (hit !== undefined) return hit;
  const file = fileOf(username);
  let model: LocalModel | null = null;
  try {
    const j = file ? (JSON.parse(readFileSync(file, "utf-8")) as Partial<LocalModel>) : null;
    const url = addressOf(j?.url);
    if (url && typeof j?.model === "string" && j.model) {
      const contextLength = contextLengthOf(j.contextLength);
      model = {
        url,
        model: j.model,
        ...(j.thinking === true ? { thinking: true } : {}),
        ...(typeof contextLength === "number" ? { contextLength } : {}),
      };
    }
  } catch {
    /* none saved */
  }
  cache.set(username, model);
  return model;
}

/**
 * The local model this account's text jobs go to, or null. Who may have one is asked again here, at every use: a file
 * saved before the server became a hosted one, or before its owner stopped being an admin, is not read.
 */
export const localModelOf = (username: string): LocalModel | null => (mayHave(username) ? saved(username) : null);

export function dropLocalModel(username: string): void {
  const file = fileOf(username);
  if (file) rmSync(file, { force: true });
  cache.delete(username);
  cache.delete(username.toLowerCase());
}

/** The names a model server lists at GET /v1/models, 200 at most; none when it does not answer within 3 seconds. */
async function modelsAt(url: string): Promise<string[]> {
  try {
    const r = await fetch(`${url}/v1/models`, { signal: AbortSignal.timeout(3000) });
    const j = (await r.json()) as { data?: Array<{ id?: unknown }> | null };
    return (j.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string" && !!id).slice(0, 200);
  } catch {
    return [];
  }
}

export const localModelApp = new Hono<{ Variables: AuthVars }>();

localModelApp.use("*", async (c, next) =>
  isCloud()
    ? c.json({ error: "A local model is for an install on your own computer: this server has none" }, 403)
    : mayHave(c.get("user").username)
      ? next()
      : c.json({ error: "Only an admin sets a local model" }, 403),
);

localModelApp.get("/", (c) => c.json(saved(c.get("user").username) ?? {}));

localModelApp.get("/models", async (c) => {
  const url = addressOf(c.req.query("url"));
  return c.json({ models: url ? await modelsAt(url) : [] });
});

localModelApp.put("/", async (c) => {
  const username = c.get("user").username;
  const file = fileOf(username);
  if (!file) return c.json({ error: "No local model for this account" }, 400);
  const b = (await c.req.json().catch(() => null)) as { url?: unknown; model?: unknown; thinking?: unknown; contextLength?: unknown } | null;
  if (b?.url === null) {
    rmSync(file, { force: true });
    cache.set(username, null);
    return c.json({});
  }
  const url = addressOf(b?.url);
  if (!url) return c.json({ error: "Type the address the model answers at, like http://localhost:11434" }, 400);
  const model = typeof b?.model === "string" ? b.model.trim() : "";
  if (!/^\S{1,200}$/.test(model)) return c.json({ error: "Type the model's name the way its server lists it" }, 400);
  if (b?.thinking !== undefined && typeof b.thinking !== "boolean") return c.json({ error: "Thinking must be true or false" }, 400);
  const contextLength = contextLengthOf(b?.contextLength);
  if (contextLength === null) return c.json({ error: `Context length must be a whole number between ${MIN_CONTEXT_LENGTH} and ${MAX_CONTEXT_LENGTH}` }, 400);
  const next: LocalModel = {
    url,
    model,
    ...(b?.thinking === true ? { thinking: true } : {}),
    ...(typeof contextLength === "number" ? { contextLength } : {}),
  };
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  renameSync(tmp, file);
  cache.set(username, next);
  return c.json(next);
});
