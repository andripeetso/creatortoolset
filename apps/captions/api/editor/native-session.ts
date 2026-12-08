import { Hono, type Context } from "hono";
import type { Draft, Timeline, VersionPlan } from "../../contracts/editor";
import { editChat } from "../assistant";
import type { AuthVars } from "../auth";
import { librariesHere } from "../library/access";
import { mayChange, mayUse } from "../users";
import { exportGaps } from "./carry";
import { draftView } from "./edits";
import { rendersOf } from "./preview";
import { qaOf } from "./qa";
import { wordsFor } from "./revise";
import { draftNames, editRole, editWorkspacePerms, filedAs, gradeOf, handCut, ownerOf, readDraft, readEdit, readStep, redactLocalPaths, seesEdit } from "./store";

/**
 * Single round-trip hydration payload for the native Metal editor (GET /api/editor/:id/drafts/:name/native-bundle).
 * Uses the exact same auth and workspace visibility checks as GET /api/editor/:id/drafts/:name.
 */

export interface NativeEditorVersion {
  name: string;
  title: string;
  active: boolean;
  filed?: Draft["filed"];
}

export interface NativeEditorTakeIndex {
  lineId: string;
  text: string;
  takeCount: number;
}

export interface NativeEditorBundle {
  editId: string;
  editName: string;
  draftName: string;
  title: string;
  workspaceId: string;
  projectId?: string;
  readOnly: boolean;
  draft: Draft;
  versions: NativeEditorVersion[];
  plans: VersionPlan[];
  takesIndex: NativeEditorTakeIndex[];
  chatId: string | null;
  libraries: Array<{ id: string; name: string }>;
}

export const nativeSessionApp = new Hono<{ Variables: AuthVars }>();

type C = Context<{ Variables: AuthVars }>;
const notFound = (c: C) => c.json({ error: "Not found", code: "not_found" }, 404);

nativeSessionApp.get("/:id/drafts/:name/native-bundle", async (c) => {
  const rawUser = c.get("user");
  const user = Array.isArray(rawUser.off) ? rawUser : { ...rawUser, off: [] };
  const e = readEdit(c.req.param("id") ?? "");
  const role = await editRole(user.username, e);
  const name = c.req.param("name");
  const d = e && role ? readDraft(e.id, name) : null;
  if (!e || !role || !d) return notFound(c);
  const { perms } = await editWorkspacePerms(user.username, e);
  if (!mayUse(user, "editor", perms)) {
    return c.json({ error: "This app isn't switched on for your account", code: "TOOL_ACCESS" }, 403);
  }

  const plan = readStep(e.id, "plan");
  const reviewStep = readStep(e.id, "review");
  const titleOf = (n: string) => e.marks?.[n]?.label || plan?.plans.find((p) => p.name === n)?.title || n;

  const allNames = draftNames(e.id);
  const otherDrafts = new Map<string, NonNullable<ReturnType<typeof readDraft>>>();
  const others: Record<string, Timeline> = {};
  for (const n of allNames) {
    if (n === name) continue;
    const o = readDraft(e.id, n);
    if (o) {
      otherDrafts.set(n, o);
      others[n] = o.timeline;
    }
  }

  const filed = filedAs(e.id, name, d.timeline, reviewStep);
  const timeline = redactLocalPaths(d.timeline, user.username === ownerOf(e));
  const draft: Draft = {
    ...d,
    timeline,
    qa: qaOf(d.timeline, others),
    exportGaps: exportGaps(d.timeline, !!(await gradeOf(ownerOf(e), e.bundle))),
    view: draftView(d.timeline, wordsFor(d.timeline)),
    filed,
    renders: rendersOf(d.timeline),
    handCut: handCut(e.id, name, d),
  };

  const versions: NativeEditorVersion[] = allNames
    .filter((n) => n === name || !e.marks?.[n]?.trashedAt)
    .map((n) => {
      const other = n === name ? d : otherDrafts.get(n);
      const versionFiled = n === name ? filed : (other ? filedAs(e.id, n, other.timeline, reviewStep) : null);
      return {
        name: n,
        title: titleOf(n),
        active: n === name,
        filed: versionFiled,
      };
    });

  const takesIndex: NativeEditorTakeIndex[] = (plan?.lines ?? []).map((l) => ({
    lineId: l.id,
    text: l.text,
    takeCount: l.takes.length,
  }));

  const readOnly = !mayChange(user, "editor", perms) || !(await seesEdit(user.username, e));
  const chatId = editChat(user.username, e.id)?.id ?? null;
  const libraries = mayUse(user, "media", perms)
    ? (await librariesHere(user.username, e.projectId)).map((l) => ({ id: l.id, name: l.name }))
    : [];

  const bundle: NativeEditorBundle = {
    editId: e.id,
    editName: e.name,
    draftName: name,
    title: titleOf(name),
    workspaceId: e.workspaceId,
    ...(e.projectId ? { projectId: e.projectId } : {}),
    readOnly,
    draft,
    versions,
    plans: plan?.plans ?? [],
    takesIndex,
    chatId,
    libraries,
  };

  return c.json(bundle);
});
