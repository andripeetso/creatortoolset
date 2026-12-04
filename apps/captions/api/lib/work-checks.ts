/**
 * Registry of background-work liveness checks, kept in a leaf module so tool modules
 * (exports, clips, automations, workshop, captions-job, editor/ended) register synchronously
 * without starting a background dynamic import of `api/assistant` during module evaluation.
 */

export type WorkEnd = { status: "done" | "failed" | "stopped"; detail?: string };
/** A card's work, asked by its card id: null while it still runs, its end once it is over, undefined when the card is not this check's. */
export type WorkCheck = (id: string, username: string) => WorkEnd | null | undefined | Promise<WorkEnd | null | undefined>;
export type RegisteredWorkCheck = { idStart: string; check: WorkCheck };

const checks: RegisteredWorkCheck[] = [];

/**
 * One rule for every card in every chat (owner, 2026-11-16: "if the process isn't running it shouldn't be spinning,
 * it should have a stopped state"): each kind of work says here whether a card of it still runs. A card whose work
 * ended without telling the chat (a restart, a crash, a stop or delete on another path) gets its end from sweepWork.
 */
export function checkWork(idStart: string, check: WorkCheck): void {
  checks.push({ idStart, check });
}

export function workChecks(): RegisteredWorkCheck[] {
  return checks;
}
