import { describe, expect, it } from "vitest";
import type { ProvidersView } from "@contracts/providers";
import { planAlert } from "./limits";

const H = 3600_000;
const viewWith = (note: string, at: number) => ({ workspace: null, own: null, limits: [], checks: { mac1: { ok: true, ms: 1, note, at } } }) as unknown as ProvidersView;

describe("planAlert", () => {
  const at = Date.UTC(2026, 11, 8, 12);
  const note = "Your Antigravity plan's limit is reached; it resets in 3 days, 18 hours.";
  it("counts a reset said as a span down from when the AI said it", () => {
    expect(planAlert(viewWith(note, at), at + 2 * H)?.text).toBe("Antigravity limit reached · resets in 3d 16h");
  });
  it("is gone once that reset has passed", () => {
    expect(planAlert(viewWith(note, at), at + 91 * H)).toBeNull();
  });
  it("keeps a clock time as the AI said it", () => {
    expect(planAlert(viewWith("Your Codex plan's weekly limit is reached; it resets 5:00 PM.", at), at + H)?.text).toBe("Codex weekly limit reached · resets 5:00 PM");
  });
});
