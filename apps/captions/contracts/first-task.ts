/** Durable pointers only. The project, its media and its jobs stay in their normal stores. */
export type FirstTask =
  | { kind: "captions"; id: string; sample: boolean }
  | { kind: "edit"; id: string; draft: string }
  | { kind: "write"; id: string }
  | { kind: "ideas" | "library" | "start" | "connect" | "agents" | "social" | "own" | "account" };

export interface FirstBookmark {
  workspace: string | null;
  revision: number;
  attempt?: string;
  /** Keep the previous shortcut while its replacement is importing. */
  pending?: boolean;
  task: FirstTask | null;
}

const id = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,128}$/.test(v);
export function firstTask(raw: unknown): FirstTask | null {
  if (!raw || typeof raw !== "object") return null;
  const { kind, id: ref, draft, sample } = raw as Record<string, unknown>;
  switch (kind) {
    case "write": return id(ref) ? { kind, id: ref } : null;
    case "edit": return id(ref) && id(draft) ? { kind, id: ref, draft } : null;
    case "captions": return id(ref) ? { kind, id: ref, sample: sample === true } : null;
    case "connect": case "agents": case "social": case "account": case "own":
    case "ideas": case "library": case "start": return { kind };
    default: return null;
  }
}

export function firstDestination(task: FirstTask): string {
  switch (task.kind) {
    case "captions": return "/captions?project=" + encodeURIComponent(task.id);
    case "edit": return "/editor/" + encodeURIComponent(task.id) + "/" + encodeURIComponent(task.draft) + "?first=1";
    case "write": return "/workshop/sessions/" + encodeURIComponent(task.id) + "?first=1";
    case "ideas": return "/analyzer?first=1";
    case "library": return "/editor?new=1&first=1";
    case "start": return "/?setup=start";
    default: return "/?setup=" + task.kind + "&alone=1&first=1";
  }
}
