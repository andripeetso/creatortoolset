import { describe, expect, it } from "vitest";
import type { ProvidersView } from "@contracts/providers";
import type { LimitsIdentity } from "@contracts/providers";
import { noticeOf, planAlert, putAwayTill } from "./limits";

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
  it("leaves out a plan put away till its reset, and shows it again after", () => {
    const alert = planAlert(viewWith(note, at), at + H)!;
    expect(planAlert(viewWith(note, at), at + H, { [alert.key]: alert.until! })).toBeNull();
    expect(planAlert(viewWith(note, at), at + H, { [alert.key]: at - H })?.key).toBe(alert.key);
  });
  it("stays put away when a later call puts the same reset a little later", () => {
    const alert = planAlert(viewWith(note, at), at)!;
    const put = { [alert.key]: putAwayTill(alert, at) };
    expect(planAlert(viewWith("Your Antigravity plan's limit is reached; it resets in 1 hour.", at + 89.5 * H), at + 90.2 * H, put)).toBeNull();
  });
  it("puts a short cooldown away till it ends and no longer, so the next one shows", () => {
    const short = planAlert(viewWith("rate_limit_error (reset after 30m0s).", at), at)!;
    expect(putAwayTill(short, at)).toBe(at + H / 2);
    expect(putAwayTill({ ...short, until: undefined }, at)).toBe(at + 24 * H);
  });
  it("leaves out a reading whose reset has passed: the plan is back", () => {
    const stale = { driver: "claude", label: "default", state: "ok", windows: [{ id: "five_hour", label: "Session", kind: "session", usedPercent: 100, resetsAt: at - 1 }], at: at - H, device: "mac-a", online: false, instances: [] };
    expect(planAlert({ workspace: null, own: null, checks: {}, limits: [stale] } as unknown as ProvidersView, at)).toBeNull();
  });
  it("warns again once a plan put away while low is used up, and shows the next plan meanwhile", () => {
    const week = (usedPercent: number) => ({ id: "seven_day", label: "Weekly", kind: "weekly", usedPercent, resetsAt: at + 48 * H });
    const view = (used: number, note?: string) =>
      ({
        workspace: null,
        own: null,
        checks: note ? { mac1: { ok: true, ms: 1, note, at } } : {},
        limits: [{ driver: "claude", label: "default", state: "ok", windows: [week(used)], at: at - 1, device: "mac-a", online: true, instances: [] }],
      }) as unknown as ProvidersView;
    const low = planAlert(view(85), at)!;
    const put = { [low.key]: low.until! };
    expect(planAlert(view(85), at, put)).toBeNull();
    expect(planAlert(view(85, note), at, put)?.text).toContain("Antigravity");
    expect(planAlert(view(100), at, put)?.text).toContain("used up");
  });
  it("keeps a clock time as the AI said it", () => {
    expect(planAlert(viewWith("Your Codex plan's weekly limit is reached; it resets 5:00 PM.", at), at + H)?.text).toBe("Codex weekly limit reached · resets 5:00 PM");
  });
});

describe("noticeOf", () => {
  const login = (driver: LimitsIdentity["driver"]) => ({ driver, label: "default", state: "no_login", windows: [], at: 0, device: "mac-a", online: true, instances: [] }) as LimitsIdentity;
  it("names the AI whose sign-in is missing", () => {
    expect(noticeOf(login("codex"))).toBe("No ChatGPT sign-in in this account folder.");
    expect(noticeOf(login("antigravity"))).toBe("No Antigravity sign-in on this Mac.");
    expect(noticeOf(login("claude"))).toBe("No Claude sign-in in this account folder.");
  });
});
