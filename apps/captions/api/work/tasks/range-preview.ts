import path from "node:path";
import type { Device } from "../../../contracts/providers";
import { readable, safeEditFile } from "../../editor/media";
import { atFor, editFiles, foldersForDevice, lightKey } from "../../editor/reach";
import { inspectRange, drawRange, RANGE, RANGE_CHECK, rangeFile, specialFile, verifyRange, type RangeRequest, type RangeResult, type CheckRequest } from "../../editor/range-preview";
import { editRole, editWorkspacePerms, postFiles, readEdit, seesEdit } from "../../editor/store";
import { blobs } from "../../library/db";
import { withSignal, writeJsonAtomic } from "../../library/media/run";
import { findUser, mayChange } from "../../users";
import { cacheAway, segmentsDir } from "../cache";
import { downloadsAllowFor } from "../offline";
import { serverPreferred, serverWeight, serverWorks } from "../server-work";
import { keep, taskKind, taskOf, type TaskRow } from "../tasks";

type Job = TaskRow & { input: RangeRequest };

async function authorized(t: TaskRow, id: string) {
  const edit = readEdit(id);
  const actor = findUser(t.actor);
  if (!edit || !actor || edit.workspaceId !== (t.input as RangeRequest | CheckRequest).workspace || (edit.projectId ?? null) !== t.workspace || !(await editRole(t.actor, edit)) ||
      !(await seesEdit(t.actor, edit)) || !mayChange(actor, "editor", (await editWorkspacePerms(t.actor, edit)).perms))
    throw new Error("This edit is no longer available.");
  const held = taskOf(t.id);
  if (!held || held.state !== "running" || held.claim_id !== t.claim_id) throw new Error("Preview stopped.");
}

/** Use the editor's masked version, folder mappings and download policy. Resolve only the selected
 * inputs. A missing shot elsewhere in the edit never holds up the excerpt. */
function placement(t: Job, device?: Device) {
  const q = t.input;
  if (q.computer && device?.id !== q.computer) return;
  const paths: Record<string, string> = {};
  const post = postFiles(q.edit, q.variant);
  const rows = new Map(editFiles(q.edit, q.variant).map(r => [r.id, r]));
  const serverRuns = serverWorks(t.workspace, t.actor) && serverWeight(t.actor) > 0 &&
    !q.ids.some(id => rows.get(id)?.source_key.startsWith("mac:") && !rows.get(id)?.proxy && !post[id]);
  const allows = downloadsAllowFor(t.actor);
  const folders = device && foldersForDevice(t.actor, device);
  for (const [i, id] of q.ids.entries()) {
    const name = q.names[i]!;
    if (post[id]) {
      if (device && !q.computer) return;
      paths[name] = post[id]!;
      continue;
    }
    if (q.tl.sources[id]?.file) continue;
    const row = rows.get(id);
    if (!row) return;
    if (device) {
      const at = atFor(row, device.id, folders!, allows, serverRuns && !q.computer);
      if (!at) return;
      if ("path" in at) paths[name] = at.path;
    } else if (row.source_key.startsWith("mac:") && !row.proxy) return;
  }
  return paths;
}

taskKind<RangeRequest, RangeResult>(RANGE, {
  can: (device, task) => !(serverPreferred(task.workspace, task.actor) && placement(task)) && !!placement(task, device),
  canRunOnServer: task => !!placement(task),
  inputFor: (device, task) => ({ ...task.input, paths: placement(task, device) }),
  async serve(t, name) {
    const q = t.input as RangeRequest;
    await authorized(t, q.edit);
    await verifyRange(q);
    if (name === "full" || name === "mix") return specialFile(q, name);
    const id = q.ids[q.names.indexOf(name)];
    if (!id) return;
    const post = postFiles(q.edit, q.variant)[id];
    if (post) return t.held_by === "server" && !q.computer ? post : undefined;
    const generated = q.tl.sources[id]?.file;
    if (generated) return safeEditFile(q.edit, generated);
    const row = editFiles(q.edit, q.variant).find(r => r.id === id);
    if (!row) return;
    if (t.held_by === "server") return readable(row.play ?? id, row.source_key);
    const key = lightKey(row);
    if (key && downloadsAllowFor(t.actor)(row.library_id)) return blobs.localCopy(key);
  },
  async run(q, ctx) {
    let cache: string | null = null;
    if (ctx.where === "computer" && !cacheAway()) {
      try { cache = segmentsDir(); } catch { /* Worker has no account cache yet. */ }
    }
    ctx.beat("Rendering selected frames");
    const result = await drawRange(q, path.join(ctx.dir, "range.mp4"), ctx.file, ctx.signal, cache);
    return { result, files: ["range.mp4"] };
  },
  async apply(t, result, files) {
    const q = t.input;
    if (!files["range.mp4"] || result?.request_digest !== q.key || result.artifact !== q.artifact ||
        result.coverage?.frames !== q.bounds.end - q.bounds.start) throw new Error("The preview did not match this request.");
    await verifyRange(q);
    await authorized(t, q.edit);
    const file = rangeFile(q.edit, q.artifact);
    await keep(files["range.mp4"], file);
    await writeJsonAtomic(file + ".json", result);
  },
});

taskKind<CheckRequest, Awaited<ReturnType<typeof inspectRange>>>(RANGE_CHECK, {
  async serve(t, name) {
    const q = t.input as CheckRequest;
    if (name !== "range.mp4") return;
    await authorized(t, q.edit);
    return rangeFile(q.edit, q.artifact);
  },
  async run(q, ctx) {
    const file = await ctx.file("range.mp4");
    const result = await withSignal(ctx.signal, () => inspectRange(file, q));
    return { result };
  },
  async apply(t, result) {
    const q = t.input;
    await authorized(t, q.edit);
    await writeJsonAtomic(rangeFile(q.edit, q.artifact) + "." + q.key + ".json", result);
  },
});
