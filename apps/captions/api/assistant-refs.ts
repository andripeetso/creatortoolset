import {
  ASSISTANT_REF_KINDS,
  MAX_REFS,
  refKey,
  type AssistantRef,
  type AssistantRefInput,
  type AssistantRefKind,
} from "../contracts/assistant";
import { videoSkillById } from "../contracts/video-skills";
import { mayUse, type SessionUser } from "./users";
import { librariesHere } from "./library/access";
import { libraryDb } from "./library/db";
import { contextFiles, ownedSession, readDoc } from "./workshop";
import { sharedHere } from "./lib/workshop/workspace";
import { inProjectOf } from "./lib/project-of";
import { findStyle, listedIn } from "./editor/styles";
import { carouselStyles, findAnimation } from "./editor/animation-styles";
import { editRole, readEdit, seesEdit } from "./editor/store";
import { readMeta, workspaceOfVideo } from "./review";
import { dockSkills, videoSettings } from "./lib/skills";

export { refKey };

const KINDS = new Set<string>(ASSISTANT_REF_KINDS);
const MAX_ID_LEN = 120;

export const REF_NOT_HERE = "One of those tagged items is not in this workspace or no longer exists: remove it and add it again";

/** Check and deduplicate `refs` from POST /turn's body. Throws a user-facing Error on invalid shape. */
export function parseRefs(raw: unknown): AssistantRefInput[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_REFS) {
    throw new Error(`Tag up to ${MAX_REFS} items at a time.`);
  }
  const seen = new Set<string>();
  const out: AssistantRefInput[] = [];
  for (const item of raw) {
    const x = (item && typeof item === "object" ? item : null) as Record<string, unknown> | null;
    if (
      !x ||
      typeof x.kind !== "string" ||
      !KINDS.has(x.kind) ||
      typeof x.id !== "string" ||
      !x.id.trim() ||
      x.id.length > MAX_ID_LEN ||
      (x.subId !== undefined && (typeof x.subId !== "string" || !x.subId.trim() || x.subId.length > MAX_ID_LEN))
    ) {
      throw new Error("A tagged item did not come through: remove it and add it again.");
    }
    const clean: AssistantRefInput = {
      kind: x.kind as AssistantRefKind,
      id: x.id,
      ...(typeof x.subId === "string" ? { subId: x.subId } : {}),
    };
    const key = refKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Verify every tagged item belongs to `user` in the chat's workspace (workspaceScope must be active when `ws` is set),
 * filling in server-verified titles and details. Returns null if any item is missing, belongs to another account/workspace,
 * or belongs to a tool switched off for this account.
 */
export async function resolveRefs(
  user: SessionUser,
  refs: AssistantRefInput[],
  ws?: string,
): Promise<AssistantRef[] | null> {
  if (!refs.length) return [];

  // lazy caches so multiple refs of the same kind only hit disk/DB once
  let libraryIds: Set<string> | null = null;
  let knowledgeList: Awaited<ReturnType<typeof contextFiles>> | null = null;
  let skillsList: Awaited<ReturnType<typeof dockSkills>> | null = null;
  let videoPrefs: Awaited<ReturnType<typeof videoSettings>> | undefined;
  let styleOwner: string | null = null;
  const inWs = listedIn(ws);

  const out: AssistantRef[] = [];
  for (const ref of refs) {
    switch (ref.kind) {
      case "libraryFolder": {
        if (!mayUse(user, "media")) return null;
        if (!libraryIds) {
          libraryIds = new Set((await librariesHere(user.username, ws)).map((l) => l.id));
        }
        const row = libraryDb()
          .prepare("SELECT id, library_id, name, kind, rule FROM collections WHERE id = ?")
          .get(ref.id) as { id: string; library_id: string; name: string; kind: string; rule: string | null } | undefined;
        if (!row || !libraryIds.has(row.library_id)) return null;
        out.push({
          kind: "libraryFolder",
          id: row.id,
          subId: row.library_id,
          title: row.name,
          detail: row.kind === "smart" || row.rule ? "Smart folder" : "Media Library",
        });
        break;
      }
      case "workshop": {
        if (!mayUse(user, "workshop")) return null;
        const s = await ownedSession(ref.id, user);
        if (!s || (ws && s.projectId && s.projectId !== ws)) return null;
        out.push({
          kind: "workshop",
          id: s.id,
          title: s.title || "Untitled project",
          detail: "Project",
        });
        break;
      }
      case "workshopPiece": {
        if (!mayUse(user, "workshop")) return null;
        if (!ref.subId) return null;
        const s = await ownedSession(ref.id, user);
        if (!s || (ws && s.projectId && s.projectId !== ws)) return null;
        const doc = await readDoc(s.id, ref.subId);
        if (!doc) return null;
        out.push({
          kind: "workshopPiece",
          id: s.id,
          subId: doc.id,
          title: doc.title || "Untitled piece",
          detail: s.title || "Project",
        });
        break;
      }
      case "editingStyle": {
        if (!mayUse(user, "editor")) return null;
        // in a workspace given to a team member, GET /api/editor/styles lists the team owner's styles (editor/routes.ts settingsOf)
        if (styleOwner === null) styleOwner = (await sharedHere(user))?.owner ?? user.username;
        const s = findStyle(styleOwner, ref.id);
        if (!s || !inWs(s)) return null;
        out.push({
          kind: "editingStyle",
          id: s.id,
          title: s.name,
          detail: "Editing style",
        });
        break;
      }
      case "animationStyle": {
        if (!mayUse(user, "editor")) return null;
        const s = findAnimation(user.username, ref.id);
        if (!s || !inWs(s)) return null;
        out.push({
          kind: "animationStyle",
          id: s.id,
          title: s.name,
          detail: "Animation style",
        });
        break;
      }
      case "carouselStyle": {
        if (!mayUse(user, "design")) return null;
        const s = carouselStyles(user.username).find((x) => x.id === ref.id);
        if (!s || !inWs(s)) return null;
        out.push({
          kind: "carouselStyle",
          id: s.id,
          title: s.name,
          detail: "Carousel style",
        });
        break;
      }
      case "edit": {
        if (!mayUse(user, "editor")) return null;
        const e = readEdit(ref.id);
        if (!e || e.trashedAt) return null;
        if (!(await editRole(user.username, e)) || !(await seesEdit(user.username, e))) return null;
        if (ws && e.projectId && e.projectId !== ws) return null;
        out.push({
          kind: "edit",
          id: e.id,
          title: e.name,
          detail: "Edit",
        });
        break;
      }
      case "review": {
        if (!mayUse(user, "review")) return null;
        const meta = await readMeta(ref.id);
        if (!meta || meta.deletedAt) return null;
        let allowed = meta.owner === user.username || user.role === "admin";
        if (!allowed) {
          const editId = meta.versions.find((v) => v.draft)?.draft?.edit;
          if (editId) {
            const e = readEdit(editId);
            if (e && (await editRole(user.username, e)) && (await seesEdit(user.username, e))) allowed = true;
          }
        }
        if (!allowed) return null;
        if (ws) {
          const videoWs = await workspaceOfVideo(meta);
          if (videoWs) {
            if (videoWs !== ws) return null;
          } else {
            const ownerKeep = await inProjectOf({ username: meta.owner } as SessionUser, ws);
            if (ownerKeep ? !ownerKeep(undefined) : meta.owner !== user.username) return null;
          }
        }
        out.push({
          kind: "review",
          id: meta.id,
          title: meta.name,
          detail: "Review",
        });
        break;
      }
      case "knowledge": {
        if (!mayUse(user, "workshop")) return null;
        if (!knowledgeList) knowledgeList = await contextFiles(user);
        const s = knowledgeList.find((x) => x.id === ref.id);
        if (!s) return null;
        out.push({
          kind: "knowledge",
          id: s.id,
          title: s.title || s.name,
          detail: "Knowledge",
        });
        break;
      }
      case "skill": {
        const video = videoSkillById(ref.id);
        if (video) {
          if (!mayUse(user, "editor")) return null;
          videoPrefs ??= await videoSettings(user.username);
          if (videoPrefs[video.format]?.on === false) return null;
          out.push({ kind: "skill", id: video.id, title: video.name, detail: "Built-in video skill" });
          break;
        }
        if (!skillsList) skillsList = await dockSkills(user.username);
        const s = skillsList.find((x) => x.id === ref.id);
        if (!s) return null;
        out.push({
          kind: "skill",
          id: s.id,
          title: s.name,
          detail: "Skill",
        });
        break;
      }
    }
  }
  return out;
}

const quote = (s: string) => JSON.stringify(s);

/** Fact lines for `newestFacts` in api/assistant.ts: exact ids and tool parameters for every tagged item. */
export function refsSaid(refs: AssistantRef[]): string {
  const skills = refs.filter((r) => r.kind === "skill" && !videoSkillById(r.id));
  const others = refs.filter((r) => r.kind !== "skill");
  const lines: string[] = [];
  if (others.length) {
    const described = others.map((r) => {
      switch (r.kind) {
        case "libraryFolder":
          return `Media Library folder ${quote(r.title)} (folder id ${r.id}; pass as media_search folder or editor_create broll_folder)`;
        case "workshop":
          return `Workshop project ${quote(r.title)} (session id ${r.id}; read with workshop_session)`;
        case "workshopPiece":
          return `Workshop piece ${quote(r.title)} in project ${quote(r.detail ?? "")} (session id ${r.id}, doc id ${r.subId}; read with workshop_session)`;
        case "editingStyle":
          return `Editing style ${quote(r.title)} (style id ${r.id}; pass to editor_create as style, or use editor_style_use for an existing edit)`;
        case "animationStyle":
          return `Animation style ${quote(r.title)} (animation_style id ${r.id}; pass to editor_create / editor_update as animation_style)`;
        case "carouselStyle":
          return `Carousel style ${quote(r.title)} (style id ${r.id}; pass look: ${quote(r.title)} to design_get)`;
        case "edit":
          return `AI Editor edit ${quote(r.title)} (edit id ${r.id}; read with editor_get)`;
        case "review":
          return `Review video ${quote(r.title)} (review id ${r.id}; read with get_review)`;
        case "knowledge":
          return `Knowledge file ${quote(r.title)} (file id ${r.id}; read with workspace_files)`;
        case "skill":
          return "";
      }
    });
    lines.push(`The user tagged ${others.length === 1 ? "this item" : "these items"} from their workspace: ${described.join("; ")}. Use these exact ids directly with your tools.`);
  }
  for (const ref of refs) {
    const video = ref.kind === "skill" && videoSkillById(ref.id);
    if (video) lines.push(
      `The user selected the built-in ${quote(video.name)} skill. Call editor_guide with format=${quote(video.format)} and the original brief. Apply only the requested part of the process. Use passes=true for detailed production guidance. Keep the creator’s style choices.`,
    );
  }
  if (skills.length) {
    lines.push(
      `The user explicitly invoked ${skills.length === 1 ? "this skill" : "these skills"}: ${skills.map((s) => quote(s.title)).join(", ")}. Call skill_read with ${skills.length === 1 ? "that name" : "each name"} and follow it for this reply.`,
    );
  }
  return lines.join("\n");
}

const MARK_KIND: Record<AssistantRefKind, string> = {
  libraryFolder: "library folder",
  workshop: "project",
  workshopPiece: "piece",
  editingStyle: "editing style",
  animationStyle: "animation style",
  carouselStyle: "carousel style",
  edit: "edit",
  review: "review",
  knowledge: "knowledge",
  skill: "skill",
};

/** Compact history markers for earlier user messages (`marks` in api/assistant.ts). */
export const refMarks = (refs: AssistantRef[]): string[] =>
  refs.map((r) =>
    r.kind === "workshopPiece"
      ? `[piece: ${r.title} in ${r.detail ?? r.id}, session ${r.id}, doc ${r.subId}]`
      : r.kind === "skill"
      ? `[skill: ${r.title}]`
      : `[${MARK_KIND[r.kind]}: ${r.title}, id ${r.id}]`,
  );
