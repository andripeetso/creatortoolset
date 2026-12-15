import { libraryDb } from "../library/db";
import { libraryWorkspace } from "../work/server-work";
import { MAX_VOICE_CHARS, directionError, voicePlan } from "../../contracts/voice-direction";
import type { DatabaseSync } from "node:sqlite";
import { VOICE_MODEL } from "../editor/voice";
import { hash, requireProject } from "../library/documentary";
import { ToolError, type Args, type ToolContext } from "./types";

// Record only a digest of the guide actually returned to this turn. Installed skills can be edited between runs.
export function noteGuidance(actor: string, turn: string, kind: "skill_read" | "editor_guide", args: Args, result: unknown) {
  if (!result) return;
  const name = kind === "skill_read" ? String(args.name) : String(args.format ?? "default");
  libraryDb().prepare("INSERT OR REPLACE INTO film_guidance VALUES(?,?,?,?,?)").run(actor, turn, name, kind, hash(result));
}
export function guidance(ctx: ToolContext) {
  return ctx.turn ? libraryDb().prepare("SELECT name,kind,digest FROM film_guidance WHERE actor=? AND turn=?").all(ctx.user.username, ctx.turn) : [];
}
interface Script {
  text: string;
  performance: string;
  revision: number;
  digest: string;
  changed: number[];
  adjacent: number[];
  approved?: string;
  production?: string;
  takes: Record<number, { key: string; version?: string; pending?: boolean; save?: string; voice?: string; stability?: number; tts_text?: string }>;
}
export function scriptRevision(text: string, performance: string, prior?: Script): Script {
  if (prior && text === prior.text && performance === prior.performance) return prior;
  const before = prior?.text.split("\n") ?? [],
    after = text.split("\n");
  const changed = Array.from({ length: Math.max(before.length, after.length) }, (_, i) => i + 1).filter((i) => before[i - 1] !== after[i - 1]);
  const adjacent = [...new Set(changed.flatMap((i) => [i - 1, i + 1]))].filter((i) => i > 0 && i <= after.length && !changed.includes(i));
  const same = prior?.text === text;
  const takes: Script["takes"] = {};
  if (prior) {
    const beforeParts = voicePlan(prior.text, true);
    const afterParts = voicePlan(text, true);
    for (const [id, take] of Object.entries(prior.takes)) {
      const n = Number(id);
      if (take.pending || (afterParts[n - 1] && beforeParts[n - 1]?.text === afterParts[n - 1]?.text)) takes[n] = take;
    }
  }
  return {
    text,
    performance,
    revision: (prior?.revision ?? 0) + 1,
    digest: hash(text),
    changed,
    adjacent,
    ...(same ? { approved: prior.approved, production: prior.production } : {}),
    takes,
  };
}
export async function scriptTool(d: DatabaseSync, lib: string, project: string, a: Args, ctx: ToolContext) {
  const name = requireProject(d, lib, project);
  const read = (): Script | undefined => {
    const row = d.prepare("SELECT data FROM film_scripts WHERE library_id=? AND project=? ORDER BY revision DESC LIMIT 1").get(lib, project);
    return row ? JSON.parse(String(row.data)) : undefined;
  };
  const prior = read();
  if (a.action === "script") {
    if (typeof a.text !== "string" || !a.text.trim() || typeof a.performance !== "string" || !a.performance.trim())
      throw new ToolError("Give the complete spoken script and separate performance plan");
    const next = scriptRevision(a.text, a.performance, prior);
    if (next !== prior) d.prepare("INSERT INTO film_scripts VALUES(?,?,?,?,?)").run(lib, project, next.revision, next.digest, JSON.stringify(next));
    return { ...next, passages: voicePlan(next.text, true) };
  }
  if (!prior) throw new ToolError("Save the script and performance notes first");
  if (a.action === "read_script") return { ...prior, passages: voicePlan(prior.text, true) };
  if (prior.revision !== a.revision || prior.digest !== a.digest) throw new ToolError("Review the current script revision");
  const persist = () => {
    if (read()?.revision !== prior.revision) throw new ToolError("The script has changed");
    d.prepare("UPDATE film_scripts SET data=? WHERE library_id=? AND project=? AND revision=?").run(
      JSON.stringify(prior),
      lib,
      project,
      prior.revision,
    );
  };
  const label = name + " · script " + prior.revision + " · " + prior.digest.slice(0, 10);
  if (a.action === "approve_script") {
    await ctx.sure("Approve the exact spoken words in " + label + "?");
    if (JSON.stringify(read()) !== JSON.stringify(prior)) throw new ToolError("Read the latest script before approval");
    prior.approved = prior.digest;
    persist();
    return prior;
  }
  if (a.action !== "take_plan" && prior.approved !== prior.digest) throw new ToolError("This script is awaiting review");
  if (a.action === "production") {
    await ctx.sure("Start full production of " + label + " with the approved recordings?");
    if (JSON.stringify(read()) !== JSON.stringify(prior)) throw new ToolError("Read the latest script before production");
    prior.production = prior.digest;
    persist();
    return prior;
  }
  const parts = voicePlan(prior.text, true);
  const n = Number(a.part),
    part = parts[n - 1];
  if (!part || !Number.isInteger(n) || typeof a.voice !== "string" || !a.voice.trim()) throw new ToolError("Choose a voice and numbered passage");
  const pronunciation = typeof a.tts_text === "string" ? a.tts_text.trim() : "";
  if (pronunciation.length > MAX_VOICE_CHARS) throw new ToolError("Shorten the pronunciation copy for this passage.");
  const stability = a.stability as number | undefined;
  const invalid = directionError({ stability });
  if (invalid) throw new ToolError(invalid);
  const settings = { voice: a.voice, stability, ...(pronunciation && pronunciation !== part.text ? { tts_text: pronunciation } : {}) };
  const request = {
    ...part,
    projectId: libraryWorkspace(lib) ?? undefined,
    ...settings,
    timestamps: true,
    reuse: true,
  };
  const key = hash({ ...request, model: VOICE_MODEL }),
    old = prior.takes[n];
  if (a.action === "take_plan") {
    return {
      part: n, ...request, model: VOICE_MODEL, characters: (settings.tts_text ?? part.text).length,
      existing: old, recheck: [n - 1, n + 1].filter(i => parts[i - 1]),
      status: old?.pending ? "pending" : old?.key === key && old.version && !a.retake ? "saved" : "may_charge",
    };
  }
  if (old?.pending && old.save) {
    const result = await ctx.json("/api/editor/voice/saved/" + encodeURIComponent(old.save));
    if (result.waiting) return result;
    const fresh = read();
    if (!result.versionId || fresh?.revision !== prior.revision || fresh.takes[n]?.key !== old.key) throw new ToolError("Check the saved recording");
    prior.takes = fresh.takes;
    const { pending, save, ...receipt } = old;
    prior.takes[n] = { ...receipt, version: String(result.versionId) };
    persist();
    if (old.key === key) return { ...result, reused: true };
  } else if (old?.pending) {
    throw new ToolError("Verify the previous voice job before ordering a pickup");
  }
  if (old?.key === key && old.version && !a.retake) return old;
  await ctx.sure("Spend voice credits for passage " + n + " (" + (settings.tts_text ?? part.text).length + " characters) of " + label + " with " + a.voice + "?" +
    (settings.tts_text ? "\nPronunciation copy\n" + settings.tts_text : ""));
  if (JSON.stringify(read()) !== JSON.stringify(prior)) throw new ToolError("Read the latest recording status");
  prior.takes[n] = { key, ...settings, pending: true };
  persist();
  const result = await ctx.json("/api/editor/voice", "POST", { ...request, retake: a.retake === true });
  const fresh = read();
  if (fresh?.revision !== prior.revision || fresh.takes[n]?.key !== key) throw new ToolError("The script has changed. Check the saved recording");
  prior.takes = fresh.takes;
  prior.takes[n] = {
    key,
    ...settings,
    pending: !!result.waiting,
    version: result.versionId as string,
    save: result.save as string,
    voice: String((result.voice as Args | undefined)?.id ?? settings.voice),
  };
  persist();
  return { ...result, part: n, recheck: [n - 1, n, n + 1].filter((i) => !!parts[i - 1]) };
}
