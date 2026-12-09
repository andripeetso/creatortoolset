/**
 * API keys for the paid services, in two lists:
 *
 *   MY_KEYS       the person's own keys (Settings → API keys). Each account's keys are saved on the server
 *                 ($DATA_DIR/my-keys/<user>.json, api/my-keys.ts); a tool that needs one and has none says which to add.
 *   SERVICE_KEYS  the server's fallback keys (Settings → API keys → Server keys, admins only, api/service-keys.ts). A key saved there
 *                 wins over the same name in the server's .env, which keeps working as before when nothing is saved.
 *
 * Apify (other creators' posts) is an API key too, saved by /api/instagram/apify and shown on the same page.
 * `what` is the one line a row shows: the tools that use the key.
 *
 *   GET /api/my-keys          → MyKeyView[]   (never a key, only its last 4)
 *   PUT /api/my-keys/:env     { value: string | null }  (null = forget it)
 *   GET /api/service-keys     → ServiceKeyView[]   (admins; never a key, only its last 4)
 *   PUT /api/service-keys/:env  { value: string | null }  (null = forget it, the .env's own applies again)
 */

export const SERVICE_KEYS = [
  // never an admin's own AI (my-keys.ts serverKeyOf): only the team budgets' while Team use is on (teamAiKey)
  { env: "ANTHROPIC_API_KEY", name: "Anthropic API", what: "Team budgets, while Team use is on", where: "https://console.anthropic.com/settings/keys" },
  { env: "NVIDIA_API_KEY", name: "NVIDIA", what: "Studio Voice in the Audio Enhancer", where: "https://build.nvidia.com" },
  { env: "ELEVENLABS_API_KEY", name: "ElevenLabs", what: "Voice isolation in the Audio Enhancer, and a voice made from a script in the Editor", where: "https://elevenlabs.io/app/settings/api-keys" },
  { env: "DEEPGRAM_API_KEY", name: "Deepgram", what: "Captions and transcripts in Caption Studio and the Media Library", where: "https://console.deepgram.com" },
  { env: "OPENAI_API_KEY", name: "OpenAI", what: "Media Library transcripts without Deepgram, and search by meaning on Creator Toolset Cloud", where: "https://platform.openai.com/api-keys" },
  { env: "PERPLEXITY_API_KEY", name: "Perplexity", what: "Accuracy check and research in the Content Workshop", where: "https://www.perplexity.ai/account/api" },
  { env: "LIBRARY_S3_ACCESS_KEY", name: "Media Library access key", what: "Cloud storage for Media Library files" },
  { env: "LIBRARY_S3_SECRET_KEY", name: "Media Library secret key", what: "Goes with the access key" },
  { env: "TYPESAFE_API_KEY", name: "TypeSafe Jev", what: "Content Analyzer comments and ideas, and Content Workshop rules" },
] as const;

export type ServiceKeyEnv = (typeof SERVICE_KEYS)[number]["env"];

export interface ServiceKeyView {
  env: ServiceKeyEnv;
  name: string;
  what: string;
  where?: string;
  /** settings = pasted here; server = only in the .env; null = not set anywhere */
  source: "settings" | "server" | null;
  last4?: string;
}

/** The sections of the API keys page, in order. */
export type MyKeyGroup = "voice" | "research" | "ai";

export const MY_KEYS = [
  { env: "DEEPGRAM_API_KEY", name: "Deepgram", group: "voice", what: "Captions and transcripts in Caption Studio and the Media Library", where: "https://console.deepgram.com" },
  { env: "ELEVENLABS_API_KEY", name: "ElevenLabs", group: "voice", what: "Voice isolation in the Audio Enhancer, and a voice made from a script in the Editor", where: "https://elevenlabs.io/app/settings/api-keys" },
  { env: "NVIDIA_API_KEY", name: "NVIDIA", group: "voice", what: "Studio Voice in the Audio Enhancer", where: "https://build.nvidia.com" },
  { env: "PERPLEXITY_API_KEY", name: "Perplexity", group: "research", what: "Accuracy check and research in the Content Workshop", where: "https://www.perplexity.ai/account/api" },
  { env: "YOUTUBE_API_KEY", name: "YouTube Data API", group: "research", what: "Public YouTube channels followed in Social accounts", where: "https://console.cloud.google.com/apis/library/youtube.googleapis.com" },
  { env: "OPENAI_API_KEY", name: "OpenAI", group: "ai", what: "Media Library transcripts without Deepgram, and search by meaning on Creator Toolset Cloud", where: "https://platform.openai.com/api-keys" },
  { env: "TYPESAFE_API_KEY", name: "TypeSafe Jev", group: "ai", what: "Content Analyzer comments and ideas, and Content Workshop rules" },
  { env: "GEMINI_API_KEY", name: "Gemini API", group: "ai", what: "What happens when in each Media Library video, from its picture and sound, and the pictures Designer makes", where: "https://aistudio.google.com/apikey" },
  // last: read only when the account has no AI of its own (api/ai-complete.ts onApiKey); the page hides it then, unless a key is saved
  { env: "ANTHROPIC_API_KEY", name: "Anthropic API", group: "ai", what: "Used by the tools, except Content Workshop, when there is no AI provider", where: "https://console.anthropic.com/settings/keys" },
] as const satisfies ReadonlyArray<{ env: string; name: string; group: MyKeyGroup; what: string; where?: string }>;

export type MyKeyEnv = (typeof MY_KEYS)[number]["env"];

/**
 * A model the person runs themselves, on Settings → Providers (api/local-model.ts): the address its server answers at
 * and the model's name there, both typed by the person, with optional thinking and context length settings. An install's
 * own admin only; Cloud servers refuse all three routes.
 *
 *   GET /api/my-keys/local-model              → LocalModel | {}
 *   PUT /api/my-keys/local-model              { url, model, thinking?, contextLength? } | { url: null }  (null = forget it)
 *   GET /api/my-keys/local-model/models?url=  → { models: string[] }  (what that address lists; none when it does not answer)
 */
export interface LocalModel {
  url: string;
  model: string;
  /** Leave model thinking on instead of sending thinking: disabled. Default off (short contexts fill before output). */
  thinking?: boolean;
  /** Optional context window in tokens, passed as options.num_ctx on /api/chat servers such as Ollama. */
  contextLength?: number;
}

export interface MyKeyView {
  env: MyKeyEnv;
  name: string;
  what: string;
  where?: string;
  set: boolean;
  last4?: string;
  /**
   * Without a key of your own: the server's key that serves you. Only for a platform admin (or the sole account of an
   * own-computer install): the last four characters, never the key. `from` says where the server's key was pasted.
   */
  server?: { from: "env" | "settings"; last4: string };
}
