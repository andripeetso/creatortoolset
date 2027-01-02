import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { timelineFacts, type EditInsight, type RenderEvidence } from "../../contracts/edit-insight";
import { env, hasTeam } from "../lib/env";
import { writeJsonAtomic } from "../lib/write-json";
import { findUser, LOCAL_USER, mayUse } from "../users";
import { currentPreview } from "./look";
import type { LocalRenderCheckResult } from "./pack";
import { draftNames, editDir, editRole, editWorkspacePerms, filedAs, newestDraft, readDraft, readEdit, seesEdit, serialFor, type EditMeta } from "./store";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const noteFile = (id: string, user: string) => path.join(env.dataDir, "editor-preferences", digest(user), id + ".json");
const evidenceFile = (id: string, version: string) => path.join(editDir(id), "checks", digest(version) + ".json");

async function stored<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

export async function savePreferences(id: string, user: string, before: string, text: string) {
  return serialFor(id, async () => {
    const file = noteFile(id, user);
    if ((await stored<string>(file) ?? "") !== before) return false;
    await writeJsonAtomic(file, text);
    return true;
  });
}

// Keep file identity server-side. A replaced render at the same path invalidates the report.
export async function renderIdentity(file: string) {
  const s = await stat(file, { bigint: true });
  return digest([file, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("|"));
}
type Saved = Omit<RenderEvidence, "current"> & { identity: string };

export async function recordCheck(id: string, version: string, revision: number, file: string, identity: string, result: LocalRenderCheckResult) {
  const { audio, anomalies } = result;
  const report: Saved = {
    identity, revision, at: Date.now(), video: result.video.ok, issues: result.issues.length,
    ...(!anomalies || anomalies.unchecked ? {} : { black: anomalies.blackFrames.length, freezes: anomalies.frozenFrames.length }),
    ...(audio && !audio.unchecked && { audio: { lufs: audio.integratedLufs, peak: audio.truePeakDbtp, sampled: audio.sampled } }),
    findings: [
      ...(anomalies?.blackFrames.map(f => ({ label: "Black segment", seconds: f.startS })) ?? []),
      ...(anomalies?.frozenFrames.map(f => ({ label: "Still segment", seconds: f.startS })) ?? []),
      ...(result.pictures?.matches.map(m => ({ label: "Possible replay", seconds: m.at_s })) ?? []),
      ...(audio?.issues.map(i => ({ label: i.code.toLowerCase().replaceAll("_", " "), seconds: i.atS })) ?? []),
      ...(audio?.speechVsBed && audio.speechVsBed.separationDb < 8 ? [{ label: "Low speech separation" }] : []),
    ],
    scriptPercent: result.scriptCoverage?.coveragePct,
    frameSeconds: result.frames?.map(f => f.timeS) ?? [], scriptChecked: !!result.scriptCoverage,
  };
  await serialFor(id, async () => {
    const draft = readDraft(id, version);
    if (!draft || (draft.rev ?? 0) !== revision || await renderIdentity(file) !== identity) return;
    if (await currentPreview(id, version, draft.timeline) === file) await writeJsonAtomic(evidenceFile(id, version), report);
  });
}

export async function insight(edit: EditMeta, version: string, user: string): Promise<EditInsight | null> {
  const id = edit.id;
  const draft = readDraft(id, version);
  if (!draft || edit.marks?.[version]?.trashedAt) return null;
  const revision = draft.rev ?? 0;
  const [preferences, saved] = await Promise.all([stored<string>(noteFile(id, user)), stored<Saved>(evidenceFile(id, version))]);
  const review = filedAs(id, version, draft.timeline);
  let evidence: RenderEvidence | undefined;
  if (saved) {
    const { identity, ...fields } = saved;
    const file = saved.revision === revision && await currentPreview(id, version, draft.timeline).catch(() => null);
    evidence = { ...fields, current: !!file && await renderIdentity(file).catch(() => "") === identity };
  }
  return { id, version, revision, ...timelineFacts(draft.timeline), preferences: preferences ?? "",
    feedbackCount: edit.feedback?.filter(f => !f.variant || f.variant === version).length ?? 0,
    ...(review && { review: { assetId: review.assetId, n: review.n } }), evidence };
}

export async function editReminder(username: string, workspace?: string, chatEdit?: string | null, page?: string) {
  const match = /^\/?editor\/([0-9a-f-]{36})(?:\/([^/?#]+))?(?:[?#]|$)/.exec(page ?? "");
  const id = chatEdit || match?.[1];
  if (!id) return "";
  const edit = readEdit(id);
  const user = hasTeam() ? findUser(username) : LOCAL_USER;
  if (!user || !edit || !await editRole(username, edit) || !await seesEdit(username, edit)) return "";
  const { perms, wsId } = await editWorkspacePerms(username, edit);
  if (workspace && ![wsId, edit.workspaceId, edit.projectId].includes(workspace)) return "";
  if (!mayUse({ username, role: user.role, off: user.off ?? [], cloud: false }, "editor", perms)) return "";
  const selected = match?.[1] === id && match[2] ? decodeURIComponent(match[2]) : undefined;
  const version = selected ?? newestDraft(id, draftNames(id).filter(v => !edit.marks?.[v]?.trashedAt));
  if (!version) return "";
  const facts = await insight(edit, version, username);
  if (!facts) return "";
  // Keep the full report available on demand without repeating long time lists on each turn.
  const evidence = facts.evidence && { ...facts.evidence, frameSeconds: undefined, findings: undefined,
    framesExtracted: facts.evidence.frameSeconds.length };
  const quoted = JSON.stringify({ ...facts, evidence }).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return "\nSaved edit context (" + (selected ? "open version" : "latest draft, not necessarily the requested version") +
    "). Preferences are personal suggestions for this edit only. Current requests take precedence. Frame times mean extraction only. Old checks do not cover new edits.\n" + quoted;
}
