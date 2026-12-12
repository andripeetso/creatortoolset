import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env } from "./env";
import { USERNAME_RE } from "../users";
import type { Tool, HomeTile } from "../../contracts/tools";
import type { FirstBookmark, FirstTask } from "../../contracts/first-task";
import type { CliId } from "../../contracts/local-ai";
import type { PlanId } from "../../contracts/plans";

interface Saved {
  first?: Record<string, FirstBookmark>;
  tools?: Tool[];
  /** Home tiles the person switched off under Settings → Tools; every other one shows. Absent = none hidden. */
  hidden?: HomeTile[];
  plan?: PlanId;
  done?: boolean;
  mcpTo?: CliId[];
}

export const fileOf = (u: string) =>
  USERNAME_RE.test(u) ? path.join(env.dataDir, "setup", `${u}.json`) : null;

export function read(u: string): Saved | null {
  const f = fileOf(u);
  try {
    return f ? (JSON.parse(readFileSync(f, "utf-8")) as Saved) : null;
  } catch {
    return null;
  }
}

export function write(u: string, s: Saved): void {
  const f = fileOf(u);
  if (!f) throw new Error("No setup for this account");
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(`${f}.tmp`, JSON.stringify(s));
  renameSync(`${f}.tmp`, f);
}

const creating = new Set<string>();
const pending = (first: FirstBookmark) => first.pending ?? first.task?.kind === "start";

/** Check and reserve synchronously, before either route can create a second project.
 * Completed attempts survive a lost reply and a server restart in the Home bookmark. */
export function claimFirstCreation(user: string, workspace: string | null | undefined, attempt: unknown) {
  if (attempt === undefined) return { kind: "ordinary" } as const;
  const first = read(user)?.first?.[workspace ?? ""];
  if (!first || !attempt || first.attempt !== attempt) return { kind: "stale" } as const;
  if (!pending(first)) return { kind: "saved", task: first.task } as const;
  const key = JSON.stringify([user, workspace ?? "", attempt]);
  if (creating.has(key)) return { kind: "busy" } as const;
  creating.add(key);
  return { kind: "reserved", release: () => creating.delete(key) } as const;
}

/** Commit the reference before replying. Losing the response still leaves the project on Home.
 * A newer attempt, another workspace or a dismissal wins over a late creation. */
export function recordFirstCreation(user: string, workspace: string | undefined | null, attempt: unknown, task: FirstTask) {
  if (typeof attempt !== "string" || !attempt) return;
  const saved = read(user);
  const key = workspace ?? "";
  const first = saved?.first?.[key];
  if (!first || first.attempt !== attempt || !pending(first)) return;
  write(user, { ...saved, first: { ...saved?.first, [key]: { ...first, task, pending: false, revision: first.revision + 1 } } });
}
