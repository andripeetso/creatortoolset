import { writeFile } from "node:fs/promises";
import path from "node:path";
import { SOUND_TASK } from "../../../contracts/sfx";
import { env, serverKind } from "../../lib/env";
import type { ProbeSummary } from "../../library/media/probe";
import { taskKind } from "../tasks";
import type { SoundInput } from "../../editor/chatgpt-sfx";

taskKind<SoundInput, ProbeSummary>(SOUND_TASK, {
  // A shared computer may process video for others, but only its owner can use its subscription.
  can: (d, t) => d.owner === t.actor && !!d.report?.drivers.some((p) => p.driver === "codex" && p.installed && p.signedIn !== false),
  canRunOnServer: (t) => serverKind() === "mac" && t.actor === (env.appSecret ? env.adminUsername : "local"),
  retry: false,
  async run({ prompt, seconds }, ctx) {
    const { codexSound } = await import("../../lib/codex-sound");
    const { probe } = await import("../../library/media/probe");
    const file = path.join(ctx.dir, "effect.wav");
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(16 * 60_000)]);
    ctx.beat("Making a sound effect with ChatGPT");
    const beat = setInterval(() => ctx.beat("Making a sound effect with ChatGPT"), 30_000);
    try {
      await writeFile(file, await codexSound(prompt, seconds, ctx.dir, signal), { signal });
      const result = await probe(file);
      if (!result.acodec || !result.duration || result.vcodec) throw new Error("ChatGPT Sound returned an unreadable recording.");
      return { result, files: ["effect.wav"] };
    } finally {
      clearInterval(beat);
    }
  },
  async apply(t, probe, files) {
    const { saveToLibrary } = await import("../../library/routes");
    const { libraryDb } = await import("../../library/db");
    const { lib, prompt } = t.input;
    const name = prompt.replace(/[/\\]/g, " ").slice(0, 100) + ".wav";
    const file = files["effect.wav"];
    if (!file || !probe?.acodec || !(probe.duration > 0) || probe.vcodec) throw new Error("Missing sound recording.");
    const saved = await saveToLibrary(t.actor, file, name, [], lib, false, "effect", { probe });
    if (!saved) throw new Error("Could not save the sound in this Media Library.");
    if ("error" in saved) throw new Error(saved.error);
    const db = libraryDb();
    let version = "versionId" in saved ? saved.versionId : null;
    if ("duplicateOf" in saved) {
      const existing = db
        .prepare("SELECT current_version_id AS id FROM assets WHERE id = ? AND library_id = ?")
        .get(saved.duplicateOf, lib) as { id: string } | undefined;
      if (!existing) throw new Error("The original recording is no longer available.");
      version = existing.id;
    }
    db.prepare("INSERT OR REPLACE INTO sound_receipts (digest, library_id, version_id, save_ref) VALUES (?, ?, ?, ?)").run(
      t.ref,
      lib,
      version,
      "waiting" in saved ? saved.save : null,
    );
  },
});
