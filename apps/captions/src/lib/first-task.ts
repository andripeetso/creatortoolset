import type { FirstBookmark, FirstTask } from "@contracts/first-task";
import { TOOLS } from "@contracts/tools";
import { canUse, useAuth } from "./auth";
import { useSetup } from "./setup";
import { useWorkspace } from "./workspace";

export function newAttempt() {
  return globalThis.crypto.randomUUID?.() ?? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

/** Reserve the visible revision before import. Late completions cannot overwrite a newer choice. */
export async function firstWriter(begin?: { attempt: string; expected?: FirstBookmark }) {
  const workspace = useWorkspace.getState().currentProjectId;
  const user = useAuth.getState().me;
  const current = () => user && user.username === useAuth.getState().me?.username && workspace === useWorkspace.getState().currentProjectId;
  const view = await useSetup.getState().load();
  let first = view?.first;
  if (!view || !first || first.workspace !== workspace || !current()) throw new Error("Reopen Home and try again.");
  const finish = !view.done || !view.tools ? { done: true, tools: view.tools ?? TOOLS.filter((t) => canUse(user, t)) } : {};
  if (begin) {
    const expected = begin.expected;
    if (expected && (expected.workspace === workspace ? expected.revision !== first.revision : first.revision > 0) && first.attempt !== begin.attempt)
      throw new Error("Another window changed the project. Reopen Home.");
    if (first.attempt !== begin.attempt || first.task?.kind !== "start") {
      const claim = { ...first, task: { kind: "start" as const }, attempt: begin.attempt };
      await useSetup.getState().save({ ...finish, first: claim });
      first = { ...claim, revision: first.revision + 1 };
    }
  }
  const reserved = first;
  return async (task: FirstTask | null) => {
    if (!current()) return false;
    if (begin && (task?.kind === "edit" || task?.kind === "write")) {
      const saved = (await useSetup.getState().load())?.first;
      if (saved?.attempt === begin.attempt && saved.task?.kind === task.kind && saved.task.id === task.id) return !!current();
    }
    await useSetup.getState().save({ ...finish, first: { ...reserved, task } });
    return !!current();
  };
}
