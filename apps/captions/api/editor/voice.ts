import { createHash } from "node:crypto";
import { alignedWords, remapDisplayWords, saveAlignment } from "./voice-alignment";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono, type Context } from "hono";
import type { FavoriteVoice, MadeVoice, Voice, VoicesView } from "../../contracts/editor";
import { directionError, MAX_VOICE_CHARS, type VoiceDirection } from "../../contracts/voice-direction";
import type { AuthVars } from "../auth";
import { creditBack, creditOut, isOutOfCredits } from "../credits";
import { taskFor } from "../work/tasks";
import { wakeWorker } from "../library/wake";
import { ensureLibrary, inAskedWorkspace, librariesHere, mainSourceFor, mayAdd, mayWrite } from "../library/access";
import { blobs, libraryDb } from "../library/db";
import { hasWaveform } from "./voice-check";
import { enqueueJob } from "../library/jobs";
import { probe } from "../library/media/probe";
import { resolveProjectId } from "../lib/workshop/workspace";
import { saveToLibrary, voiceDestinationError } from "../library/routes";
import { recordService } from "../lib/service-usage";
import { keyFor } from "../my-keys";
import { workspacePermissionsOf } from "../lib/workspaces";
import { mayChange } from "../users";
import { change, read } from "./styles";

/**
 * A voice made from text, for a video with nothing filmed: the script is spoken by one of the person's ElevenLabs
 * voices (their own key, their own credits) and saved in their Media Library as a recording. That recording is a take
 * like any other: an edit made from it has no picture of its own, so its whole picture comes from B-roll (broll.ts).
 * Mounted at /api/editor/voice, before /:id.
 *   GET  /   → VoicesView (the account's voices, its own first, and the one used last)
 *   POST /   { text, voice?: id or name, name? } → MadeVoice; `voice` left out = the one used last
 */

const API = "https://api.elevenlabs.io";
/** Always request ElevenLabs v4 explicitly; omitting model_id falls back to eleven_multilingual_v2. */
export const VOICE_MODEL = "eleven_v4";
/** The longest text spoken in one go: about six minutes of speech, under what every ElevenLabs model takes in one request. */
export { MAX_VOICE_CHARS };
/** A voice the account made (or cloned), not one ElevenLabs gives everyone. */
const OWN = new Set(["cloned", "generated", "professional"]);

/** What went wrong, as the person reads it; `status` is the answer's. */
export class VoiceError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 402 | 403 | 404 | 409 | 502 = 400,
  ) {
    super(message);
  }
}

/** An explicit refusal can be retried. An interrupted response may already have cost credits. */
class DeclinedRead extends VoiceError {}
class NotFound extends DeclinedRead {}

/** A call to ElevenLabs on `key`; an answer that is not ok becomes a sentence. */
async function call(key: string, url: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${API}${url}`, { ...init, headers: { "xi-api-key": key, ...init.headers }, signal: AbortSignal.timeout(5 * 60_000) });
  } catch (e) {
    throw new VoiceError("Could not reach ElevenLabs: try again later", 502);
  }
  if (res.ok) {
    creditBack("ELEVENLABS_API_KEY", key);
    return res;
  }
  const f = elevenLabsFailure(res.status, (await res.text().catch(() => "")).slice(0, 600), key, "Voices in the Editor", "voice", " (a limited key needs Text to Speech and Voices)");
  if (res.status === 404) throw new NotFound(f.message, f.status);
  if (res.status >= 400 && res.status < 500 && res.status !== 408) throw new DeclinedRead(f.message, f.status);
  throw new VoiceError(f.message, f.status);
}

/**
 * What an ElevenLabs answer that is not ok means, as the person reads it (voices and sound effects, sfx-make.ts, both
 * throw it): out of credits (counted against `key`), a refused key, a busy service, or the sentence the answer gave.
 * `made` names what was asked for; `keyNote` adds what a limited key needs.
 */
export function elevenLabsFailure(status: number, body: string, key: string, feature: string, made: string, keyNote = ""): { message: string; status: 400 | 402 | 502 } {
  // { detail: { status, message } }, or FastAPI's { detail: [{ msg }] }
  const said = (() => {
    try {
      const d = (JSON.parse(body) as { detail?: unknown }).detail;
      const one = Array.isArray(d) ? d[0] : d;
      return typeof one === "string" ? one : String((one as { message?: unknown; msg?: unknown })?.message ?? (one as { msg?: unknown })?.msg ?? "");
    } catch {
      return "";
    }
  })();
  if (isOutOfCredits(status, body)) {
    creditOut("ELEVENLABS_API_KEY", key, feature);
    return { message: "The ElevenLabs account is out of credits: add credits at elevenlabs.io", status: 402 };
  }
  if (status === 401) return { message: `ElevenLabs refused the key${said ? ` (${said})` : ""}: check it in Settings → API keys${keyNote}`, status: 400 };
  if (status === 403) return { message: `ElevenLabs refused the key${said ? ` (${said})` : " (missing permissions)"}: check permissions in Settings → API keys${keyNote}`, status: 400 };
  if (status === 429) return { message: "ElevenLabs is busy: try again in a minute", status: 502 };
  return { message: `ElevenLabs could not make the ${made}${said ? `: ${said}` : ""}`, status: 502 };
}

/** The key the voice runs on: the person's own (the server's only for its admin), or the sentence that says where to add it. */
function keyOf(user: AuthVars["user"]): string {
  const r = keyFor(user, "ELEVENLABS_API_KEY");
  if (r.missing) throw new VoiceError(r.missing);
  return r.key;
}

const VOICE_LIBRARY_URL = "https://elevenlabs.io/app/voice-library";
const voiceLink = (id: string, owner?: string | null) =>
  owner
    ? `https://elevenlabs.io/app/voice-lab/share/${encodeURIComponent(owner)}/${encodeURIComponent(id)}`
    : `${VOICE_LIBRARY_URL}?voiceId=${encodeURIComponent(id)}`;

type AccountVoice = {
  voice_id: string;
  name?: string;
  category?: string;
  fine_tuning?: { state?: Record<string, string> } | null;
  preview_url?: string | null;
  labels?: { accent?: string };
};

const accountVoice = (v: AccountVoice): Voice => ({
  id: v.voice_id,
  name: v.name || v.voice_id,
  own: OWN.has(v.category ?? ""),
  category: v.category,
  v4Training: v.fine_tuning?.state?.[VOICE_MODEL],
  ...(v.preview_url ? { preview: v.preview_url } : {}),
  ...(v.labels?.accent ? { accent: v.labels.accent } : {}),
  link: voiceLink(v.voice_id),
});

/** The account's voices, its own first. */
export async function voicesOf(key: string): Promise<Voice[]> {
  const res = await call(key, "/v2/voices?page_size=100&include_total_count=false");
  const { voices = [] } = (await res.json()) as { voices?: AccountVoice[] };
  return voices.map(accountVoice).sort((a, b) => Number(b.own) - Number(a.own));
}

/** Search ElevenLabs' shared Voice Library so users can discover voices beyond their saved list without hardcoding any. */
export async function sharedVoicesOf(key: string, filter: { search?: string; accent?: string; gender?: string; language?: string; page?: number }) {
  const page = filter.page ?? 0;
  if (!Number.isSafeInteger(page) || page < 0) throw new VoiceError("Give a whole page number starting at 0.");
  const q = new URLSearchParams({ page_size: "20", page: String(page), sort: "usage_character_count_1y" });
  for (const k of ["search", "accent", "language"] as const) {
    const value = filter[k]?.trim();
    if (value) q.set(k, value);
  }
  if (filter.gender === "male" || filter.gender === "female") q.set("gender", filter.gender);
  const res = await call(key, `/v1/shared-voices?${q}`);
  const { voices = [], has_more } = (await res.json()) as {
    voices?: (AccountVoice & { public_owner_id?: string | null; accent?: string | null })[];
    has_more?: boolean;
  };
  return {
    voices: voices.map((v) => ({
      ...accountVoice(v),
      own: false,
      ...(v.accent ? { accent: v.accent } : {}),
      link: voiceLink(v.voice_id, v.public_owner_id),
    })),
    ...(has_more ? { nextPage: page + 1 } : {}),
  };
}

/** A voice selected by ID can be outside the account's first page, including the last voice used. */
async function lookupVoiceById(key: string, id: string): Promise<Voice | null> {
  if (!/^[A-Za-z0-9]{15,32}$/.test(id)) return null;
  try {
    const res = await call(key, `/v1/voices/${encodeURIComponent(id)}`);
    const v = (await res.json()) as AccountVoice;
    if (v.voice_id !== id) throw new VoiceError("ElevenLabs returned a different voice.", 502);
    return accountVoice(v);
  } catch (e) {
    if (e instanceof NotFound) return null;
    throw e;
  }
}

/** The voice the person used last, by id. */
export const lastVoice = (username: string): string | null => read(username).voice ?? null;

/** Only an explicit choice may name a voice. The remembered choice is always an ID. */
async function pickVoice(key: string, wanted: string | null, explicit: boolean): Promise<Voice> {
  const voices = await voicesOf(key);
  const w = wanted?.toLowerCase();
  const found = explicit
    ? voices.find((v) => v.id.toLowerCase() === w) ?? voices.find((v) => v.name.toLowerCase() === w)
    : voices.find((v) => v.id === wanted);
  if (found) return found;
  const remote = wanted && await lookupVoiceById(key, wanted);
  if (remote) return remote;
  if (!voices.length) throw new VoiceError("This ElevenLabs account has no voices: add one at elevenlabs.io");
  const names = voices.slice(0, 20).map((v) => (v.own ? `${v.name} (your own)` : v.name));
  throw new VoiceError(`${explicit ? `No voice called “${wanted}”.` : "Which voice?"} Give voice: ${names.join(", ")}${voices.length > 20 ? ", and more in ElevenLabs" : ""}.`);
}

const recording = new Set<string>();
type Receipt = { version_id: string | null; save_ref: string | null; voice_name: string | null };

/** The caller has checked workspace membership and write access. Only a live task can still be saving. */
async function resolveTake(user: AuthVars["user"], lib: string, version: string | null, ref: string | null):
  Promise<{ assetId: string; title: string; libraryId: string; versionId: string } | VoiceWaits> {
  const task = ref ? taskFor("library-save", ref) : null;
  const quick = ref?.split(":")[1];
  if (ref && (!quick || !ref.startsWith(lib + ":") || !task || task.actor !== user.username))
    throw new VoiceError("Recording not found", 404);
  if (task?.state === "failed") throw new VoiceError(task.error || "The computer could not save this take.", 409);
  const saved = libraryDb().prepare(`SELECT a.id AS assetId, a.title, v.id AS versionId FROM assets a JOIN asset_versions v ON v.asset_id = a.id
    WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND ${version ? "v.id" : "v.quick"} = ?`)
    .get(lib, version ?? quick ?? null) as { assetId: string; title: string; versionId: string } | undefined;
  if (saved) {
    if (!(await mayWrite(user.username, lib, saved.assetId, saved.versionId))) throw new VoiceError("Recording not found", 404);
    return { ...saved, libraryId: lib };
  }
  if (ref && (task?.state === "queued" || task?.state === "running"))
    return { waiting: "This take is still saving. Resume when it appears in the Media Library.", save: ref };
  if (ref || version) throw new VoiceError("This take is no longer available. Restore it from Trash or choose Record again for this part.", 409);
  throw new VoiceError("Could not confirm a saved take. Check the Media Library before choosing Record again for this part.");
}

/**
 * Speaks `text` in `voice` and saves the recording in the person's Media Library.
 * ponytail: spoken inside the request (seconds for a reel's script, the page waits on "Making the voice"); a job with a state of its own when texts get long.
 */
export async function makeVoice(
  user: AuthVars["user"],
  /** edit: the edit to make from the voice (POST /api/editor's body, no sources), when its save waits for a computer */
  input: VoiceDirection & { reuse?: boolean; retake?: boolean; timestamps?: boolean; text: string; tts_text?: string; voice?: string; name?: string; edit?: Record<string, unknown>; projectId?: string },
): Promise<MadeVoice | VoiceWaits> {
  // in a workspace whose Media Library is a plug-in's source, the storage library is never shown: nothing goes where nobody looks
  const main = await mainSourceFor(user.username, input.projectId);
  if (main) throw new VoiceError(`In this workspace the Media Library is the ${main.label}: a voice cannot be added to it`);
  // the workspace's viewers and reviewers do not add media to it (the same rule as the AI Editor's routes)
  if (input.projectId && !mayChange(user, "media", workspacePermissionsOf(user.username, input.projectId))) {
    throw new VoiceError("Only the workspace's editors add a voice to its Media Library");
  }
  const text = input.text.trim();
  if (!text) throw new VoiceError("Give the text the voice says.");
  if (text.length > MAX_VOICE_CHARS) throw new VoiceError(`The text is ${text.length.toLocaleString("en-US")} characters, and one voice recording takes up to ${MAX_VOICE_CHARS.toLocaleString("en-US")}: shorten it, or make it in parts.`);
  const ttsText = typeof input.tts_text === "string" ? input.tts_text.trim() : "";
  if (ttsText.length > MAX_VOICE_CHARS) throw new VoiceError(`tts_text is ${ttsText.length.toLocaleString("en-US")} characters, and one voice recording takes up to ${MAX_VOICE_CHARS.toLocaleString("en-US")}: shorten it, or make it in parts.`);
  const spokenText = ttsText || text;
  const invalid = directionError(input);
  if (invalid) throw new VoiceError(invalid);
  const { stability, clone_strength, previous_text, next_text, timestamps = false } = input;
  const voice_settings = stability === undefined && clone_strength === undefined ? undefined : { stability, clone_strength };
  const library = await ensureLibrary(user.username, input.projectId);
  if (!library || !(await mayAdd(user, library))) throw new VoiceError("Needs a Media Library this account can add to");
  const lib = library;
  const db = libraryDb();
  const digestFor = (id: string) => createHash("sha256").update(JSON.stringify([
    VOICE_MODEL, user.username, lib, input.projectId, id, text, stability, previous_text, next_text, timestamps,
    ...(ttsText && ttsText !== text ? [ttsText] : []),
    // Preserve receipts made before clone strength was exposed, including takes with alternate spelling.
    ...(clone_strength === undefined ? [] : [{ clone_strength }]),
  ])).digest("hex");
  const find = (digest: string) => db.prepare("SELECT version_id, save_ref, voice_name FROM voice_receipts WHERE digest = ?")
    .get(digest) as Receipt | undefined;
  const resume = async (receipt: Receipt, id: string): Promise<MadeVoice | VoiceWaits> => {
    const saved = await resolveTake(user, lib, receipt.version_id, receipt.save_ref);
    if ("waiting" in saved) return saved;
    const { title, ...take } = saved;
    return { ...take, name: title, voice: { id, name: receipt.voice_name ?? id }, reused: true };
  };
  const choice = input.voice?.trim();
  const wanted = choice || lastVoice(user.username);
  // An exact ID (including the last used voice) needs no live service or key to recover local media.
  if (input.reuse && !input.retake && wanted) {
    const digest = digestFor(wanted);
    if (recording.has(digest)) throw new VoiceError("This take is already recording. Try again when it finishes.");
    const prior = find(digest);
    if (prior) return resume(prior, wanted);
  }
  const key = keyOf(user);
  const voice = await pickVoice(key, wanted, !!choice);
  const digest = digestFor(voice.id);
  // Resolve a voice named rather than identified by ID before checking for an existing recording.
  if (input.reuse && !input.retake && wanted !== voice.id) {
    const prior = find(digest);
    if (prior && !recording.has(digest)) return resume(prior, voice.id);
  }
  const problem = await voiceDestinationError(user.username, lib);
  if (problem) throw new VoiceError(problem);
  if (!input.reuse && !input.retake) return generate();
  // Another request may have finished during the destination check.
  if (recording.has(digest)) throw new VoiceError("This take is already recording. Try again when it finishes.");
  const receipt = find(digest);
  if (receipt && !input.retake) return resume(receipt, voice.id);
  // Reserve before the paid call. After a lost connection a retry must not silently buy a second take.
  if (!receipt) db.prepare("INSERT INTO voice_receipts (digest, library_id) VALUES (?, ?)").run(digest, lib);
  recording.add(digest);
  try {
    const result = await generate();
    db.prepare("UPDATE voice_receipts SET version_id = ?, save_ref = ?, voice_name = ? WHERE digest = ?")
      .run("versionId" in result ? result.versionId : null, "save" in result ? result.save : null, voice.name, digest);
    return result;
  } catch (error) {
    if (!receipt && error instanceof DeclinedRead)
      db.prepare("DELETE FROM voice_receipts WHERE digest = ?").run(digest);
    throw error;
  } finally {
    recording.delete(digest);
  }

  async function generate(): Promise<MadeVoice | VoiceWaits> {
    const res = await call(key, `/v1/text-to-speech/${encodeURIComponent(voice.id)}${timestamps ? "/with-timestamps" : ""}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model_id: VOICE_MODEL, text: spokenText, previous_text, next_text, voice_settings }) });
    // ElevenLabs says what the voice cost in its character-cost header
    void recordService({ service: "ELEVENLABS_API_KEY", key, actor: user.username, label: "Editor: voice from a script", units: Number(res.headers.get("character-cost")) || spokenText.length, unit: "characters" });
    const dir = await mkdtemp(path.join(tmpdir(), "ct-voice-"));
    try {
      const title = (input.name?.trim() || `Voice: ${text.replace(/\s+/g, " ").split(" ").slice(0, 7).join(" ")}`).replace(/[/\\]/g, " ").slice(0, 100);
      const file = path.join(dir, "voice.mp3");
      const json = res.headers.get("content-type")?.includes("json");
      const data = timestamps && json ? await res.json().catch(() => null) as Record<string, unknown> | null : null;
      const rawWords = alignedWords(data?.normalized_alignment) ?? alignedWords(data?.alignment);
      const words = rawWords && ttsText && ttsText !== text ? remapDisplayWords(rawWords, text) : rawWords;
      const audio = json ? Buffer.from(typeof data?.audio_base64 === "string" ? data.audio_base64 : "", "base64") : Buffer.from(await res.arrayBuffer());
      if (!audio.length) throw new VoiceError("ElevenLabs returned no recording. Check the request before making another take.", 502);
      await writeFile(file, audio);
      const probed = await probe(file).catch(() => null);
      const saved = await saveToLibrary(user.username, file, `${title}.mp3`, [], lib, true, undefined, {
        ...(words ? { after: { alignment: words, edit: input.edit, projectId: input.projectId } }
          : input.edit ? { after: { edit: input.edit, projectId: input.projectId } } : {}),
        ...(probed ? { probe: probed } : {}),
      });
      if (!saved) throw new VoiceError("Needs a Media Library this account can add to");
      if ("error" in saved) throw new VoiceError(saved.error, 502);
      // Upload none and their computer offline: the voice is saved there once it is back, and the edit asked for (if any)
      // is made from it then; `save` names the chat's card for it (library-save:<save>)
      if ("waiting" in saved) {
        change(user.username, f => void (f.voice = voice.id));
        return { waiting: saved.waiting, save: saved.save };
      }
      const assetId = "duplicateOf" in saved ? saved.duplicateOf : saved.assetId;
      const a = libraryDb().prepare("SELECT library_id, current_version_id FROM assets WHERE id = ?").get(assetId) as { library_id: string; current_version_id: string };
      if (words && !("duplicateOf" in saved)) saveAlignment(a.current_version_id, words);
      // A save in place can land without the probe job that normally makes the waveform.
      enqueueJob(libraryDb(), a.library_id, a.current_version_id, "wave", user.username);
      wakeWorker();
      change(user.username, (f) => void (f.voice = voice.id));
      return { versionId: a.current_version_id, assetId, libraryId: a.library_id, name: title, voice: { id: voice.id, name: voice.name } };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** A voice whose save waits for a computer: the line to show; its edit starts once it is there (editFromVoice). */
export interface VoiceWaits {
  waiting: string;
  save: string;
}

/** The edit asked for with a voice, made from it once its save landed on a computer, and started. Its id, or null. */
export async function editFromVoice(username: string, versionId: string, edit: Record<string, unknown>, projectId?: string): Promise<string | null> {
  const { createEdit } = await import("./store");
  const e = await createEdit(username, { ...edit, sources: [versionId] }, false, projectId);
  if (!e) return null;
  enqueueJob(libraryDb(), e.workspaceId, `${e.id}:`, "analyze", username, true, "edit_jobs");
  return e.id;
}

export const voiceApp = new Hono<{ Variables: AuthVars }>();
type C = Context<{ Variables: AuthVars }>;

/** The answer, or a VoiceError as its sentence and status. */
const answer = async (c: C, run: () => Promise<object>) => {
  try {
    return c.json(await run());
  } catch (e) {
    if (e instanceof VoiceError) return c.json({ error: e.message }, e.status);
    throw e;
  }
};

// Account bookmarks. Saving one never adds a provider subscription, picks a narrator or orders speech.
voiceApp.post("/favorite", (c) =>
  answer(c, async () => {
    const user = c.get("user");
    if (!mayChange(user, "editor")) throw new VoiceError("The Editor is read only", 403);
    const b = await c.req.json().catch(() => null);
    const id = typeof b?.id === "string" && b.id.trim();
    if (!id || typeof b.favorite !== "boolean") throw new VoiceError("Choose a voice and whether to keep it in Favorites.");
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (b.favorite && !name) throw new VoiceError("Give the voice a name.");
    const invalid = directionError({ stability: b.stability ?? undefined, clone_strength: b.clone_strength ?? undefined });
    if (invalid) throw new VoiceError(invalid);
    return change(user.username, (f) => {
      const saved = f.favoriteVoices ?? [];
      const old = saved.find(v => v.id === id);
      const notes = typeof b.notes === "string" ? b.notes.trim() : old?.notes;
      const stability = b.stability === undefined ? old?.stability : b.stability;
      const clone_strength = b.clone_strength === undefined ? old?.clone_strength : b.clone_strength;
      const next: FavoriteVoice = { id, name, ...(notes ? { notes } : {}), ...(stability != null ? { stability } : {}),
        ...(clone_strength != null ? { clone_strength } : {}) };
      f.favoriteVoices = !b.favorite ? saved.filter(v => v.id !== id) :
        old ? saved.map(v => v.id === id ? next : v) : [...saved, next];
      return { favorites: f.favoriteVoices };
    });
  }),
);

voiceApp.get("/", (c) =>
  answer(c, async () => {
    const user = c.get("user");
    const last = lastVoice(user.username);
    const favorites = read(user.username).favoriteVoices ?? [];
    const bookmarks = favorites.map(({ id, name }) => ({ id, name, own: false, link: voiceLink(id) }));
    if (c.req.query("favorites") === "1") return { voices: bookmarks, favorites, last };
    const saved = favorites.length ? { favorites } : {};
    const search = c.req.query("search")?.trim() || undefined;
    const accent = c.req.query("accent")?.trim() || undefined;
    const gender = c.req.query("gender")?.trim() || undefined;
    const language = c.req.query("language")?.trim() || undefined;
    const page = c.req.query("page");
    if (search || accent || gender || language || page !== undefined) {
      const result = await sharedVoicesOf(keyOf(user), { search, accent, gender, language, page: Number(page ?? 0) });
      return { ...result, ...saved, last, libraryUrl: VOICE_LIBRARY_URL } satisfies VoicesView;
    }
    let voices: Voice[] = [];
    try {
      const key = keyOf(user);
      voices = await voicesOf(key);
      if (last && !voices.some((v) => v.id === last)) {
        const prior = await lookupVoiceById(key, last);
        if (prior) voices.push(prior);
      }
      for (const v of bookmarks) if (!voices.some(x => x.id === v.id)) voices.push(v);
      return { voices, ...saved, last: voices.some((v) => v.id === last) ? last : null, libraryUrl: VOICE_LIBRARY_URL } satisfies VoicesView;
    } catch (error) {
      if (!(error instanceof VoiceError) || (!last && !bookmarks.length)) throw error;
      // A previously used voice can still recover saved takes while the provider is unavailable.
      for (const v of bookmarks) if (!voices.some(x => x.id === v.id)) voices.push(v);
      if (last && !voices.some(x => x.id === last)) voices.push({ id: last, name: "Last used voice", own: false, link: voiceLink(last) });
      return { voices, ...saved, last, libraryUrl: VOICE_LIBRARY_URL, notice: error.message } satisfies VoicesView;
    }
  }),
);

// Resume a multipart read after a computer finished saving a take. Never send its text to the provider again.
voiceApp.get("/saved/:save", (c) =>
  answer(c, async () => {
    const user = c.get("user");
    const ref = c.req.param("save");
    const [lib] = ref.split(":");
    if (!lib || !(await inAskedWorkspace(user, lib)) || !(await mayAdd(user, lib))) throw new VoiceError("Recording not found", 404);
    const saved = await resolveTake(user, lib, null, ref);
    if ("waiting" in saved) return saved;
    return { assetId: saved.assetId, versionId: saved.versionId, libraryId: saved.libraryId };
  }),
);

/** Only after checking the caller can see this version. Old workers could save an empty peaks list
 * for an audio file indexed in place without a codec. Its database row alone is not proof of a usable wave. */
export async function storedVoiceWave(id: string): Promise<unknown> {
  const row = libraryDb().prepare("SELECT storage_key FROM derivatives WHERE version_id = ? AND kind = 'wave'").get(id) as { storage_key?: string } | undefined;
  if (!row?.storage_key) return null;
  return blobs.localCopy(row.storage_key).then(f => readFile(f, "utf8")).then(s => JSON.parse(s)).catch(() => null);
}

// Explicitly prepare older takes indexed in place. Queue only the existing waveform job on a computer
// with access to the audio. The read-only pause check itself never schedules work.
voiceApp.post("/prepare", async (c) => {
  const user = c.get("user");
  if (!mayChange(user, "media")) return c.json({ error: "Media Library is read-only for your account" }, 403);
  const body = await c.req.json().catch(() => null);
  const ids: unknown = body?.version_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(v => typeof v !== "string" || !v.trim()))
    return c.json({ error: "Give 1 to 100 narration version_ids." }, 400);
  const libraries = new Set((await librariesHere(user.username)).map(l => l.id));
  const db = libraryDb();
  const find = db.prepare(`SELECT a.id, a.library_id FROM asset_versions v JOIN assets a ON a.id = v.asset_id
    WHERE v.id = ? AND a.kind IN ('audio', 'video') AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL`);
  const ready: string[] = [], pending: string[] = [], unavailable: string[] = [];
  for (const id of new Set<string>(ids)) {
    const row = find.get(id) as { id: string; library_id: string } | undefined;
    if (!row || !libraries.has(row.library_id) || !(await mayAdd(user, row.library_id)) ||
        !(await mayWrite(user.username, row.library_id, row.id, id))) {
      unavailable.push(id);
    } else if (hasWaveform(await storedVoiceWave(id))) {
      ready.push(id);
    } else {
      enqueueJob(db, row.library_id, id, "wave", user.username, true);
      pending.push(id);
    }
  }
  if (pending.length) wakeWorker();
  return c.json({ ready, pending, unavailable });
});

voiceApp.post("/", (c) => {
  // the voice is saved in the Media Library: a read-only account does not make one
  if (!mayChange(c.get("user"), "media")) return c.json({ error: "Media Library is read-only for your account", code: "READ_ONLY" }, 403);
  return answer(c, async () => {
    const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    const edit = b.edit && typeof b.edit === "object" && !Array.isArray(b.edit) ? (b.edit as Record<string, unknown>) : undefined;
    const projectId = await resolveProjectId(c.get("user"), typeof b.projectId === "string" ? b.projectId : typeof edit?.projectId === "string" ? edit.projectId : null);
    const { stability, clone_strength, previous_text, next_text } = b as VoiceDirection;
    return makeVoice(c.get("user"), {
      reuse: b.reuse === true, retake: b.retake === true, timestamps: b.timestamps === true,
      text: s(b.text), ...(typeof b.tts_text === "string" && b.tts_text.trim() ? { tts_text: b.tts_text } : {}),
      voice: s(b.voice), name: s(b.name), stability, clone_strength, previous_text, next_text,
      ...(edit ? { edit } : {}), ...(projectId ? { projectId } : {}),
    });
  });
});
