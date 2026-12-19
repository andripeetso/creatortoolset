/** The last decision on each cut. New events follow the cut even when versions are reordered. */
type Cut = { n: number; createdAt: number };
export type Decisions = {
  versions: Cut[];
  approval?: { status: string; of?: number; at?: number };
  approvals?: { status: string; version?: number; of?: number; at: string }[];
};

export function decisionCut<T extends Cut>(versions: T[], decision?: { of?: number; at?: number }) {
  if (!decision) return;
  if (decision.of !== undefined) return versions.find(v => v.createdAt === decision.of);
  return versions.filter(v => v.createdAt <= (decision.at ?? Infinity)).at(-1);
}

export function reviewDecisions({ versions = [], approval, approvals }: Decisions) {
  const byVersion = new Map<number, string>();
  for (const entry of approvals ?? []) {
    const cut = entry.of !== undefined
      ? decisionCut(versions, { of: entry.of })
      : versions.find(v => v.n === entry.version && v.createdAt <= Date.parse(entry.at));
    if (cut) byVersion.set(cut.n, entry.status);
  }
  const current = decisionCut(versions, approval)?.n;
  if (current !== undefined && approval) byVersion.set(current, approval.status);
  return { byVersion, current };
}
