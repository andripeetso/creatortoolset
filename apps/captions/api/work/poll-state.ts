import type { Device } from "../../contracts/providers";

/** How long a `/relay/wait` poll keeps a paired computer marked as actively polling for work. */
export const POLL_FRESH_MS = 120_000;
// ponytail: in memory; a restart forgets it, and the boot grace in G3 covers the first POLL_FRESH_MS
export const polled = new Map<string, number>();

export const notePoll = (id: string, now = Date.now()): void => {
  polled.set(id, now);
};

export const polls = (d: Pick<Device, "id">, now = Date.now()): boolean => now - (polled.get(d.id) ?? -Infinity) < POLL_FRESH_MS;
