import { createHash } from "node:crypto";
import { SOUND_TASK } from "../../contracts/sfx";
import { mayAdd, mayWrite } from "../library/access";
import { libraryDb } from "../library/db";
import type { SessionUser } from "../users";
import { libraryWorkspace } from "../work/server-work";
import { awaitTask, placeTask, startTask, taskFor } from "../work/tasks";
import { SfxError, type MadeSfx } from "./sfx-make";

export type SoundInput = { lib: string; prompt: string; seconds: number };
const clientSound =
  "No computer with Codex and Sound is connected for this account. If your app has ChatGPT Sound, generate the WAV there, import it with use_file (to: library, sound: effect), then place its version_id with sfx_add.";

// The same request can outlive one tool call. Reuse the exact take, including while it is being saved.
export async function chatGptSfx(user: SessionUser, input: SoundInput, timeoutMs: number): Promise<MadeSfx | { pending: true }> {
  const actor = user.username;
  const { lib, prompt, seconds } = input;
  if (!(await mayAdd(user, lib))) throw new SfxError("Needs a Media Library this account can add to");
  const ref = createHash("sha256")
    .update(JSON.stringify([actor, lib, prompt, seconds]))
    .digest("hex");
  const db = libraryDb();
  const receipt = () =>
    db.prepare("SELECT version_id, save_ref FROM sound_receipts WHERE digest = ? AND library_id = ?").get(ref, lib) as
      { version_id: string | null; save_ref: string | null } | undefined;
  let saved = receipt();
  if (!saved) {
    const workspace = libraryWorkspace(lib);
    let task = taskFor(SOUND_TASK, ref);
    if (!task || task.state === "failed" || task.state === "done") {
      if (placeTask({ kind: SOUND_TASK, actor, workspace, input }) === "wait") throw new SfxError(clientSound);
      // startTask reserves the row synchronously. A local run continues if the caller's time expires.
      const run = startTask(SOUND_TASK, ref, actor, workspace, input);
      task = taskFor(SOUND_TASK, ref);
      if (!task) await run;
      else void run.catch(() => {}); // taskOf records the error
    }
    if (!task) throw new SfxError("Could not start ChatGPT Sound.");
    const state = await awaitTask(task.id, timeoutMs);
    if (state === "waiting") return { pending: true };
    if (state === "failed") throw new SfxError(taskFor(SOUND_TASK, ref)?.error || "ChatGPT Sound could not make the effect.", 502);
    saved = receipt();
  }
  const quick = saved?.save_ref?.split(":")[1];
  const item = db
    .prepare(
      `SELECT a.id AS asset, a.title, v.id AS versionId FROM assets a JOIN asset_versions v ON v.asset_id = a.id
    WHERE a.library_id = ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL AND ${saved?.version_id ? "v.id" : "v.quick"} = ?`,
    )
    .get(lib, saved?.version_id ?? quick ?? null) as { asset: string; title: string; versionId: string } | undefined;
  if (item && (await mayWrite(actor, lib, item.asset, item.versionId))) return { versionId: item.versionId, title: item.title, seconds };
  const saving = saved?.save_ref && taskFor("library-save", saved.save_ref);
  if (saving && (saving.state === "queued" || saving.state === "running")) return { pending: true };
  throw new SfxError("The saved sound is unavailable. Check the Media Library and Trash.");
}
