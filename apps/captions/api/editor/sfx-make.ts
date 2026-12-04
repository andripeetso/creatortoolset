import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AuthVars } from "../auth";
import { creditBack } from "../credits";
import { ensureLibrary, mainSourceFor } from "../library/access";
import { libraryDb } from "../library/db";
import { nameWords } from "../library/sfx-type";
import { probe } from "../library/media/probe";
import { saveToLibrary } from "../library/routes";
import { recordService } from "../lib/service-usage";
import { keyFor } from "../my-keys";
import { librarySounds, type SfxSound } from "./sfx";
import { editFromVoice, elevenLabsFailure, type VoiceWaits } from "./voice";

/**
 * A sound effect made from a text prompt (ElevenLabs sound generation, the person's own key): saved in their Media Library
 * as a sound effect (the Sound effects folder, tagged `sound effect`), so librarySounds finds it and later edits reuse it.
 * A sound the library already has for the prompt's words is reused, and nothing is generated.
 */

const API = "https://api.elevenlabs.io";
/** The lengths ElevenLabs sound generation takes */
export const SFX_GEN_MIN_S = 0.5;
export const SFX_GEN_MAX_S = 30;

/** What went wrong, as the person reads it; `status` is the answer's. */
export class SfxError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 402 | 502 = 400,
  ) {
    super(message);
  }
}

/** A sound effect on the library: its version (to place on a timeline) and what it is called; `seconds` null when not known yet. */
export interface MadeSfx {
  versionId: string;
  title: string;
  seconds: number | null;
}

/**
 * A POST to ElevenLabs sound generation on `key`; an answer that is not ok becomes a sentence (voice.ts elevenLabsFailure).
 * `signal` ends the call early (the caller's time left); an aborted call says so in words.
 */
async function generate(key: string, body: { text: string; duration_seconds?: number }, signal?: AbortSignal): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${API}/v1/sound-generation`, {
      method: "POST",
      headers: { "xi-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(5 * 60_000), ...(signal ? [signal] : [])]),
    });
  } catch {
    throw new SfxError(signal?.aborted ? "The sound effect ran out of time: ask for it again" : "Could not reach ElevenLabs: try again later", 502);
  }
  if (res.ok) {
    creditBack("ELEVENLABS_API_KEY", key);
    return res;
  }
  const f = elevenLabsFailure(res.status, (await res.text().catch(() => "")).slice(0, 600), key, "Sound effects in the Editor", "sound effect");
  throw new SfxError(f.message, f.status);
}

/**
 * The library sound whose name or type has the most of `words` (a word of 3+ letters, as nameWords gives them); null when
 * none has one. ponytail: a plain word match, so "door" finds a door whoosh; upgrade to a tagger when that is wrong often.
 */
export function findSfx(libraryId: string, words: string[]): SfxSound | null {
  const want = [...new Set(words.filter((w) => w.length >= 3))];
  if (!want.length) return null;
  let best: SfxSound | null = null;
  let bestScore = 0;
  for (const s of librarySounds(libraryId)) {
    const have = new Set([...nameWords(s.src.name), ...(s.type ? [s.type] : [])]);
    const score = want.filter((w) => have.has(w)).length;
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Makes a sound effect from `prompt` (or reuses the library's sound for its words) and saves it in the person's Media Library.
 * `seconds` is clamped to what ElevenLabs takes; left out, ElevenLabs picks the length. `edit`: the edit to start from it
 * (POST /api/editor's body, no sources), as a voice's edit does.
 */
export async function makeSfx(
  user: AuthVars["user"],
  input: { prompt: string; seconds?: number; edit?: Record<string, unknown>; projectId?: string; signal?: AbortSignal },
): Promise<MadeSfx | VoiceWaits> {
  // in a workspace whose Media Library is a plug-in's source, the storage library is never shown: nothing goes where nobody looks
  const main = await mainSourceFor(user.username, input.projectId);
  if (main) throw new SfxError(`In this workspace the Media Library is the ${main.label}: a sound effect cannot be added to it`);
  const prompt = input.prompt.replace(/\s+/g, " ").trim();
  if (!prompt) throw new SfxError("Describe the sound effect.");
  const lib = await ensureLibrary(user.username, input.projectId);
  if (!lib) throw new SfxError("Needs a Media Library this account can add to");

  const found = findSfx(lib, nameWords(prompt));
  if (found) {
    if (input.edit) await editFromVoice(user.username, found.src.versionId, input.edit, input.projectId);
    return { versionId: found.src.versionId, title: found.src.name, seconds: found.src.dur / found.src.fps };
  }

  const r = keyFor(user, "ELEVENLABS_API_KEY");
  if (r.missing) throw new SfxError(r.missing);
  const key = r.key;
  const asked = typeof input.seconds === "number" && Number.isFinite(input.seconds) ? Math.min(SFX_GEN_MAX_S, Math.max(SFX_GEN_MIN_S, input.seconds)) : undefined;
  const res = await generate(key, { text: prompt, ...(asked ? { duration_seconds: asked } : {}) }, input.signal);
  // ponytail: records one use, not the seconds: the price list has no per-second rate for sound effects
  void recordService({ service: "ELEVENLABS_API_KEY", key, actor: user.username, label: "Editor: sound effect", units: 1, unit: "sound effect" });

  const dir = await mkdtemp(path.join(tmpdir(), "ct-sfx-"));
  try {
    const title = prompt.replace(/[/\\]/g, " ").slice(0, 100);
    const file = path.join(dir, "sound.mp3");
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
    const probed = await probe(file).catch(() => null);
    const seconds = probed?.duration || null;
    const saved = await saveToLibrary(
      user.username,
      file,
      `${title}.mp3`,
      [],
      lib,
      false,
      "effect",
      {
        ...(input.edit ? { after: { edit: input.edit, ...(input.projectId ? { projectId: input.projectId } : {}) } } : {}),
        ...(probed ? { probe: probed } : {}),
      },
    );
    if (!saved) throw new SfxError("Needs a Media Library this account can add to");
    if ("error" in saved) throw new SfxError(saved.error, 502);
    // Upload none and their computer offline: the sound is saved there once it is back, and the edit (if any) starts then
    if ("waiting" in saved) return { waiting: saved.waiting, save: saved.save };
    const assetId = "duplicateOf" in saved ? saved.duplicateOf : saved.assetId;
    const a = libraryDb().prepare("SELECT current_version_id FROM assets WHERE id = ?").get(assetId) as { current_version_id: string };
    if ("duplicateOf" in saved && probed) {
      libraryDb()
        .prepare("UPDATE asset_versions SET probe = ?, state = CASE WHEN state = 'processing' THEN 'ready' ELSE state END WHERE id = ? AND probe IS NULL")
        .run(JSON.stringify(probed), a.current_version_id);
    }
    return { versionId: a.current_version_id, title, seconds };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
