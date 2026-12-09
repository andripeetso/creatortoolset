/**
 * A list read in every workspace (the Activity list): the server keeps each tool's things to one workspace, so the list
 * is read once per workspace and merged. A row found in just one of them names it (`workspace`: it opens there); one
 * found in several (an export, a key's credit, a plug-in's row) names none. With one workspace or none, it is the
 * window's own list. A workspace whose read fails is left out; all failing rejects.
 */
export async function everyWorkspace<T>(ids: string[], read: (ws: string | null) => Promise<T[]>, key: (x: T) => string): Promise<Array<T & { workspace?: string }>> {
  // a row with no `workspace` is one with it unset
  if (ids.length < 2) return (await read(ids[0] ?? null)) as Array<T & { workspace?: string }>;
  const got = await Promise.allSettled(ids.map(read));
  const failed = got.find((g) => g.status === "rejected");
  if (failed && got.every((g) => g.status === "rejected")) throw failed.reason;
  const seen = new Map<string, { item: T; in: string[] }>();
  got.forEach((g, i) => {
    if (g.status === "rejected") return;
    for (const x of g.value) {
      const s = seen.get(key(x));
      if (s) s.in.push(ids[i]);
      else seen.set(key(x), { item: x, in: [ids[i]] });
    }
  });
  return [...seen.values()].map(({ item, in: wss }) => (wss.length === 1 ? { ...item, workspace: wss[0] } : (item as T & { workspace?: string })));
}

/** A JSON list read in one workspace (null: the window's), whatever workspace the window is in. */
export const readIn =
  <T>(url: string) =>
  async (ws: string | null): Promise<T[]> => {
    const r = await fetch(url, ws ? { headers: { "X-CT-Workspace": ws } } : undefined);
    if (!r.ok) throw new Error(`Request failed (${r.status})`);
    return (await r.json()) as T[];
  };
