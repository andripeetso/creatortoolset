// Linked computers per account. The free number comes from RELAY_FREE_LIMIT. Paid tiers come from a module a private
// build names in RELAY_LIMITS_MODULE: its default export is the LimitFor (WP10). The public broker only knows the free
// number. Anything a limit function gives that is not a whole number of 0 or more refuses the link (fail closed).
export type LimitFor = (accountId: string) => number;

export function freeLimit(n: number): LimitFor {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('RELAY_FREE_LIMIT must be a whole number, 0 or more');
  return () => n;
}

// Loads the tier module from an import() specifier (a file URL in production). Loaded once at boot: a changed tier
// table needs a restart. ponytail: no cache for the answers, a plan change shows on the next link.
export async function loadLimitModule(specifier: string): Promise<LimitFor> {
  const mod = await import(specifier);
  if (typeof mod.default !== 'function') throw new Error('RELAY_LIMITS_MODULE must default-export a function');
  const fn = mod.default as LimitFor;
  return (accountId) => {
    let n: unknown;
    try {
      n = fn(accountId);
    } catch {
      return 0;
    }
    return Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : 0;
  };
}
