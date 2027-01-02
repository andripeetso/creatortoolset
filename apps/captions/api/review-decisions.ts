/** The last decision on each cut. New events follow the cut even when versions are reordered. */
type Cut = { n: number; createdAt: number };
type Decision<S extends string> = { status: S; by?: string; of?: number; at?: number };
export type Decisions<S extends string = string> = {
  versions: Cut[];
  approval?: Decision<S>;
  approvals?: { status: S; by?: string; version?: number; of?: number; at: string }[];
};

export function decisionCut<T extends Cut>(versions: T[], decision?: { of?: number; at?: number }) {
  if (!decision) return;
  if (decision.of !== undefined) return versions.find(v => v.createdAt === decision.of);
  return versions.filter(v => v.createdAt <= (decision.at ?? Infinity)).at(-1);
}

export function reviewDecisions<S extends string>({ versions = [], approval, approvals }: Decisions<S>) {
  const decisions = new Map<number, Decision<S>>();
  const byTime = new Map(versions.map(v => [v.createdAt, v]));
  const byNumber = new Map(versions.map(v => [v.n, v]));
  for (const entry of approvals ?? []) {
    const at = Date.parse(entry.at);
    const cut = entry.of !== undefined ? byTime.get(entry.of) : entry.version == null ? undefined : byNumber.get(entry.version);
    if (!cut || (entry.of === undefined && !(cut.createdAt <= at))) continue;
    decisions.set(cut.n, { status: entry.status, by: entry.by, of: cut.createdAt, at });
  }
  const latest = versions.at(-1);
  const cut = decisionCut(versions, approval) ?? (approval?.of == null && !latest?.createdAt ? latest : undefined);
  if (cut && approval) decisions.set(cut.n, approval);
  const byVersion = new Map([...decisions].map(([n, d]) => [n, d.status]));
  return { decisions, byVersion, latest: latest && decisions.get(latest.n) };
}

export function latestDecision<S extends string>(asset: Decisions<S>) {
  return reviewDecisions(asset).latest;
}
