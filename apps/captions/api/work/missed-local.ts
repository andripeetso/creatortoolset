/** Computers that just failed to find a job's local file on disk (job id → device id → at): skipped for 10 min so another peer with the file takes it instead of looping. */
const MISSED_MS = 10 * 60_000;
const missedLocal = new Map<number, Map<string, number>>();
export const missedOn = (jobId: number | undefined, deviceId: string, now = Date.now()): boolean => {
  if (!jobId) return false;
  const m = missedLocal.get(jobId);
  const at = m?.get(deviceId);
  if (at === undefined) return false;
  if (now - at <= MISSED_MS) return true;
  m!.delete(deviceId);
  if (!m!.size) missedLocal.delete(jobId);
  return false;
};
export const noteMissedLocal = (jobId: number, deviceId: string, now = Date.now()): void => {
  for (const [id, m] of missedLocal) {
    for (const [dev, at] of m) if (now - at > MISSED_MS) m.delete(dev);
    if (!m.size) missedLocal.delete(id);
  }
  let m = missedLocal.get(jobId);
  if (!m) missedLocal.set(jobId, (m = new Map()));
  m.set(deviceId, now);
};
export const clearMissedLocal = (jobId: number) => missedLocal.delete(jobId);
