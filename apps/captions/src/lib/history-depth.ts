/** What the top bar's Back and Forward may step to (react-router keeps each entry's index in history.state.idx): up to
 *  the deepest entry reached (a push drops the ones ahead), skipping entries that were a modal (Settings, Community,
 *  Projects), so the arrows only ever move between pages. */
export const historyDepth = { deepest: 0, modal: new Set<number>() };

/** How many entries to step from `idx` (-1 back, 1 forward) to the nearest page; 0 when there is none. */
export function pageStep(idx: number, dir: -1 | 1): number {
  for (let i = idx + dir; i >= 0 && i <= historyDepth.deepest; i += dir) if (!historyDepth.modal.has(i)) return i - idx;
  return 0;
}

/** Where Back goes when the window has no page behind the one on show (the app opened right on it, as Edit on a new
 *  recording does): up to its tool's own page (`tools`: every tool's address), and from there Home. Null at Home. */
export function pageAbove(path: string, tools: readonly string[], home: string): string | null {
  if (path === home) return null;
  return tools.find((t) => path.startsWith(`${t.split("?")[0]}/`)) ?? home;
}
