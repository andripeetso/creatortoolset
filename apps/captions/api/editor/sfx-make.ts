import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SfxSound as FreeSound } from "../../contracts/sfx";
import type { AuthVars } from "../auth";
import { creditBack } from "../credits";
import { deviceEmbedModelKept } from "../lib/device-embed";
import { ensureLibrary, mainSourceFor } from "../library/access";
import { libraryDb } from "../library/db";
import { cosine, embedRoute, embedTexts, type EmbedRoute } from "../library/embed";
import { addSound, catalog } from "../library/sfx";
import { nameWords } from "../library/sfx-type";
import { probe } from "../library/media/probe";
import { saveToLibrary } from "../library/routes";
import { recordService } from "../lib/service-usage";
import { keyFor } from "../my-keys";
import { librarySounds, type SfxSound } from "./sfx";
import { editFromVoice, elevenLabsFailure, type VoiceWaits } from "./voice";

/**
 * A sound effect for a text prompt: the library's own sound for the words, else a free one the app ships (freeSfx), and
 * only then one made new (ElevenLabs sound generation, the person's own key). A shipped or made one is saved in their Media
 * Library as a sound effect (the Sound effects folder, tagged `sound effect`), so librarySounds finds it and later edits reuse it.
 * A sound the library already has is reused only when semantic cosine similarity (via embeddings when configured, else
 * high-precision weighted multi-token cosine similarity) meets SFX_REUSE_THRESHOLD (>= 0.78).
 */

const API = "https://api.elevenlabs.io";
/** The lengths ElevenLabs sound generation takes */
export const SFX_GEN_MIN_S = 0.5;
export const SFX_GEN_MAX_S = 30;
/** Strict minimum semantic / weighted cosine similarity required to reuse an existing library SFX instead of generating. */
export const SFX_REUSE_THRESHOLD = 0.78;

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

const SFX_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "onto", "sound", "sounds", "effect", "effects",
  "sfx", "audio", "clip", "noise", "old", "new", "one", "very", "some", "that", "this",
]);

/** Primary acoustic action / SFX-class words: weighted higher than object nouns/adjectives and guarded against cross-action false reuse. */
const SFX_ACTION_WORDS = new Set([
  "whoosh", "swoosh", "woosh", "wind", "sweep", "flyby", "rush",
  "swipe", "swish", "slide", "flick",
  "pop", "bubble", "blip", "plop", "boop",
  "click", "tick", "tap", "press", "switch", "button",
  "hit", "impact", "punch", "thud", "slam", "smack", "knock", "bang", "crunch", "explosion", "boom", "kick", "chop", "crash",
  "riser", "rise", "uplift", "swell", "tension", "build", "drone", "hum", "ambience", "ambient",
  "ding", "bell", "chime", "ping", "ring",
  "glitch", "static", "zap", "laser", "crackle",
  "typing", "typewriter", "keyboard", "keystroke",
  "camera", "shutter", "snap", "flash",
  "paper", "crumple", "rustle",
  "notification", "alert", "buzz", "alarm", "siren",
  "creak", "squeak", "thunder", "rain", "footstep", "clap", "whistle", "horn", "roar", "bark", "laugh", "applause",
  "transition",
]);

function stemToken(raw: string): string {
  const w = raw.toLowerCase();
  if (w.length >= 6 && w.endsWith("ing") && !SFX_ACTION_WORDS.has(w)) {
    let base = w.slice(0, -3);
    if (base.length >= 4 && base[base.length - 1] === base[base.length - 2] && !/[szlf]$/.test(base)) {
      base = base.slice(0, -1);
    }
    return base;
  }
  if (w.length >= 5 && /(sh|ch|x|z)es$/.test(w)) return w.slice(0, -2);
  if (w.length >= 4 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !SFX_ACTION_WORDS.has(w)) {
    return w.slice(0, -1);
  }
  return w;
}

function normalizeSfxTokens(words: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of words) {
    const t = stemToken(raw);
    if (t.length < 3 || SFX_STOPWORDS.has(t)) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * High-precision weighted multi-token cosine similarity between a prompt's words and a library sound's name/type.
 * Acoustic action words carry higher weight than object/material modifiers, and conflicting acoustic actions
 * (e.g. "heavy wooden door slam" vs "door whoosh") are penalized below SFX_REUSE_THRESHOLD.
 */
export function sfxSimilarity(queryWords: readonly string[], candidateName: string, candidateType?: SfxSound["type"]): number {
  const qTokens = normalizeSfxTokens(queryWords);
  const nameTokens = normalizeSfxTokens(nameWords(candidateName));
  const typeTokens = candidateType ? normalizeSfxTokens([candidateType]) : [];
  if (!qTokens.length || (!nameTokens.length && !typeTokens.length)) return 0;

  const weightOf = (t: string) => (SFX_ACTION_WORDS.has(t) ? 2 : 1);
  const qMap = new Map(qTokens.map((t) => [t, weightOf(t)]));
  const nameHasAction = nameTokens.some((t) => SFX_ACTION_WORDS.has(t));
  const cTokens = [...nameTokens];
  for (const tt of typeTokens) {
    if (!cTokens.includes(tt) && (!nameHasAction || qMap.has(tt))) cTokens.push(tt);
  }
  const cMap = new Map(cTokens.map((t) => [t, weightOf(t)]));

  let dot = 0;
  let nq = 0;
  let nc = 0;
  for (const [t, w] of qMap) {
    nq += w * w;
    const cw = cMap.get(t);
    if (cw !== undefined) dot += w * cw;
  }
  for (const w of cMap.values()) nc += w * w;
  if (!nq || !nc || dot <= 0) return 0;

  let sim = dot / Math.sqrt(nq * nc);

  // Guard against reusing an incompatible sound action that only shares an object noun (e.g. "door slam" vs "door whoosh").
  const qActions = qTokens.filter((t) => SFX_ACTION_WORDS.has(t));
  const cActions = [...new Set([...nameTokens, ...typeTokens].filter((t) => SFX_ACTION_WORDS.has(t)))];
  if (qActions.length > 0 && cActions.length > 0 && !qActions.some((a) => cActions.includes(a))) {
    sim *= 0.35;
  }

  return Math.round(sim * 1e4) / 1e4;
}

/**
 * Finds a reusable library sound whose weighted multi-token cosine similarity against `words` meets `threshold`
 * (default SFX_REUSE_THRESHOLD = 0.78). Never reuses on a brittle 1-word overlap like "door slam" -> "door whoosh".
 */
export function findSfx(libraryId: string, words: string[], threshold = SFX_REUSE_THRESHOLD): SfxSound | null {
  const want = normalizeSfxTokens(words);
  if (!want.length) return null;
  let best: SfxSound | null = null;
  let bestScore = 0;
  for (const s of librarySounds(libraryId)) {
    const score = sfxSimilarity(want, s.src.name, s.type);
    if (score >= threshold && score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Semantic SFX lookup: embeds the prompt and library SFX titles via the configured embedding route (`library/embed.ts`)
 * and reuses the top candidate only when cosine similarity >= `threshold` (0.78). Falls back cleanly to `findSfx`
 * weighted multi-token cosine similarity (>= 0.78) when embeddings are not configured or unavailable.
 */
export async function findSfxSemantic(
  libraryId: string,
  prompt: string,
  opts?: {
    actor?: string | null;
    threshold?: number;
    embed?: (texts: string[], route: EmbedRoute) => Promise<Float32Array[]>;
  },
): Promise<SfxSound | null> {
  const threshold = opts?.threshold ?? SFX_REUSE_THRESHOLD;
  const candidates = librarySounds(libraryId);
  if (!candidates.length) return null;

  let route: EmbedRoute | null = null;
  if (opts?.embed) {
    route = { model: "custom", key: "" };
  } else if (opts?.actor !== undefined) {
    try {
      const r = embedRoute(opts.actor);
      if (!("device" in r) || deviceEmbedModelKept()) route = r;
    } catch {
      route = null;
    }
  }

  if (route) {
    try {
      const labels = candidates.map((c) => (c.type ? `${c.src.name} (${c.type})` : c.src.name));
      const vecs = await (opts?.embed ?? embedTexts)([prompt, ...labels], route);
      const qVec = vecs[0];
      if (qVec && vecs.length === candidates.length + 1) {
        let best: SfxSound | null = null;
        let bestScore = 0;
        for (let i = 0; i < candidates.length; i++) {
          const cVec = vecs[i + 1];
          if (!cVec || cVec.length !== qVec.length) continue;
          const score = cosine(qVec, cVec);
          if (score >= threshold && score > bestScore) {
            best = candidates[i]!;
            bestScore = score;
          }
        }
        return best;
      }
    } catch {
      // Fall through to weighted lexical cosine similarity when embedding call fails.
    }
  }

  return findSfx(libraryId, nameWords(prompt), threshold);
}

/** The free sounds the app ships that match `prompt`'s words (>= SFX_REUSE_THRESHOLD, as a library sound is matched), best first. */
export function freeSfx(prompt: string): FreeSound[] {
  const words = nameWords(prompt);
  return catalog()
    .sounds.map((s) => ({ s, score: sfxSimilarity(words, s.title, s.type) }))
    .filter((x) => x.score >= SFX_REUSE_THRESHOLD)
    .sort((x, y) => y.score - x.score)
    .map((x) => x.s);
}

/**
 * Makes a sound effect from `prompt` (or reuses a library sound with >= 0.78 semantic/weighted similarity) and saves it
 * in the person's Media Library. `seconds` is clamped to what ElevenLabs takes; left out, ElevenLabs picks the length.
 * `edit`: the edit to start from it (POST /api/editor's body, no sources), as a voice's edit does.
 */
export async function makeSfx(
  user: AuthVars["user"],
  input: {
    prompt: string;
    seconds?: number;
    edit?: Record<string, unknown>;
    projectId?: string;
    signal?: AbortSignal;
    embed?: (texts: string[], route: EmbedRoute) => Promise<Float32Array[]>;
  },
): Promise<MadeSfx | VoiceWaits> {
  // in a workspace whose Media Library is a plug-in's source, the storage library is never shown: nothing goes where nobody looks
  const main = await mainSourceFor(user.username, input.projectId);
  if (main) throw new SfxError(`In this workspace the Media Library is the ${main.label}: a sound effect cannot be added to it`);
  const prompt = input.prompt.replace(/\s+/g, " ").trim();
  if (!prompt) throw new SfxError("Describe the sound effect.");
  const lib = await ensureLibrary(user.username, input.projectId);
  if (!lib) throw new SfxError("Needs a Media Library this account can add to");

  const found = await findSfxSemantic(lib, prompt, { actor: user.username, embed: input.embed });
  if (found) {
    if (input.edit) await editFromVoice(user.username, found.src.versionId, input.edit, input.projectId);
    return { versionId: found.src.versionId, title: found.src.name, seconds: found.src.dur / found.src.fps };
  }

  // a free sound the app ships, before one is paid for: never one the person binned (a save would put it back, the bin
  // is no copy to it), nor one under half the length asked (not for input.edit: a save that waits cannot start the edit)
  const want = typeof input.seconds === "number" && Number.isFinite(input.seconds) ? input.seconds : 0;
  const binned = libraryDb().prepare("SELECT 1 FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE a.library_id = ? AND v.sha256 = ? AND a.trashed_at IS NOT NULL LIMIT 1");
  const free = input.edit ? undefined : freeSfx(prompt).find((s) => s.seconds >= want / 2 && !binned.get(lib, s.sha256));
  if (free) {
    const saved = await addSound(user.username, lib, free);
    if (saved && "waiting" in saved) return { waiting: saved.waiting, save: saved.save };
    const id = saved && ("assetId" in saved ? saved.assetId : "duplicateOf" in saved ? saved.duplicateOf : null);
    if (id) {
      const a = libraryDb().prepare("SELECT current_version_id AS v FROM assets WHERE id = ?").get(id) as { v: string };
      return { versionId: a.v, title: free.title, seconds: free.seconds };
    }
  }

  const r = keyFor(user, "ELEVENLABS_API_KEY");
  if (r.missing) throw new SfxError(r.missing);
  const key = r.key;
  const asked = typeof input.seconds === "number" && Number.isFinite(input.seconds) ? Math.min(SFX_GEN_MAX_S, Math.max(SFX_GEN_MIN_S, input.seconds)) : undefined;
  const res = await generate(key, { text: prompt, ...(asked ? { duration_seconds: asked } : {}) }, input.signal);
  // Note: records one use, not the seconds: the price list has no per-second rate for sound effects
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
    return { versionId: a.current_version_id, title, seconds };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
