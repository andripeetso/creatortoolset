import { useEffect, useRef } from "react";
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
    if (first.attempt !== begin.attempt) {
      const claim = { ...first, task: first.task ?? { kind: "start" as const }, pending: true, attempt: begin.attempt };
      await useSetup.getState().save({ ...finish, first: claim });
      first = { ...claim, revision: first.revision + 1 };
    }
  }
  const reserved = first;
  return async (task: FirstTask | null) => {
    if (!current()) return false;
    if (begin && (task?.kind === "edit" || task?.kind === "write")) {
      const saved = (await useSetup.getState().load())?.first;
      if (!current()) return false;
      if (saved?.attempt === begin.attempt && !saved.pending && saved.task?.kind === task.kind && saved.task.id === task.id) return true;
    }
    await useSetup.getState().save({ ...finish, first: { ...reserved, task, pending: false, attempt: begin?.attempt } });
    return !!current();
  };
}

/** Keep one attempt for a retry of the same selection. Closing or changing accounts
 * invalidates late callbacks, even if the underlying project was already saved. */
export function useFirstCreation(open = true) {
  const last = useRef<{ key: string; attempt: string } | null>(null);
  useEffect(() => () => { last.current = null; }, [open]);
  return async (selection: string) => {
    const user = useAuth.getState().me?.username;
    const workspace = useWorkspace.getState().currentProjectId;
    const key = JSON.stringify([user, workspace, selection]);
    if (last.current?.key !== key) last.current = { key, attempt: newAttempt() };
    const { attempt } = last.current;
    const current = () => last.current?.attempt === attempt && user === useAuth.getState().me?.username &&
      workspace === useWorkspace.getState().currentProjectId;
    const write = await firstWriter({ attempt });
    return { attempt, current, write };
  };
}

// A stopped renderer cannot report its last write. Only a confirmed or explicitly
// cancelled attempt clears its own marker. Never start another export on reopen.
const exportKey = (project: string) => "first-video-export:" + project;
export function exportUnconfirmed(project: string) {
  try { return !!localStorage.getItem(exportKey(project)); } catch { return false; }
}

export function trackFirstExport(project: string) {
  const id = newAttempt();
  const key = exportKey(project);
  try { localStorage.setItem(key, id); } catch { /* optional recovery notice */ }
  return () => {
    try { if (localStorage.getItem(key) === id) localStorage.removeItem(key); } catch { /* unavailable */ }
  };
}
