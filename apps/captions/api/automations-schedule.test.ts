import { describe, expect, it } from "vitest";
import { normalizeSchedule, nextRunAfter, scheduleError, validTimezone } from "../contracts/automations";

const at = (iso: string) => Date.parse(iso);
const H = 3_600_000;

describe("next run: wall-clock times in the automation's zone", () => {

  it("a time that doesn't exist on the spring-forward day (02:30 Berlin) gives a sane instant, and the day after is back on 02:30", () => {
    const night = { kind: "fixed", at: "02:30" } as const;
    // 02:30 CET on the 28th is 01:30 UTC; on the 29th 02:30 never happens: the run lands at 03:30 CEST (01:30 UTC)
    const jump = nextRunAfter(night, "Europe/Berlin", at("2026-03-28T01:30:00Z"));
    expect(jump).toBe(at("2026-03-29T01:30:00Z"));
    // the 30th is CEST again: 02:30 CEST is 00:30 UTC, no drift from the gap
    expect(nextRunAfter(night, "Europe/Berlin", jump!)).toBe(at("2026-03-30T00:30:00Z"));
  });

  it("weekly Monday 09:00 Berlin counts from a Saturday to the coming Monday", () => {
    expect(new Date("2026-11-09T00:00:00Z").getUTCDay()).toBe(1); // the test's own calendar check
    const monday = { kind: "fixed" as const, weekdays: [1 as const], at: "09:00" };
    expect(nextRunAfter(monday, "Europe/Berlin", at("2026-11-07T12:00:00Z"))).toBe(at("2026-11-09T08:00:00Z"));
  });

  it("an interval counts from the last run", () => {
    expect(nextRunAfter({ kind: "interval", everyMinutes: 360 }, "UTC", at("2026-11-07T10:00:00Z"))).toBe(at("2026-11-07T10:00:00Z") + 6 * H);
  });

  it("once runs at its time, and never after it", () => {
    const once = { kind: "once", runAt: at("2026-11-12T14:00:00Z") } as const;
    expect(nextRunAfter(once, "UTC", at("2026-11-10T00:00:00Z"))).toBe(at("2026-11-12T14:00:00Z"));
    expect(nextRunAfter(once, "UTC", at("2026-11-12T14:00:00Z"))).toBeNull();
  });
});

describe("validation", () => {
  it("accepts IANA zones and refuses the rest", () => {
    expect(validTimezone("Europe/Berlin")).toBe(true);
    expect(validTimezone("UTC")).toBe(true);
    expect(validTimezone("Mars/Base")).toBe(false);
    expect(validTimezone("")).toBe(false);
  });

  it("checks each schedule kind's own fields", () => {
    expect(scheduleError({ kind: "fixed", at: "09:00" })).toBeNull();
    expect(scheduleError({ kind: "fixed", at: "25:00" })).not.toBeNull();
    expect(scheduleError({ kind: "fixed", at: "9:00" })).not.toBeNull();
    expect(scheduleError({ kind: "fixed", at: "09:00", weekdays: [7] })).not.toBeNull();
    expect(scheduleError({ kind: "fixed", at: "09:00", weekdays: [] })).not.toBeNull();
    expect(scheduleError({ kind: "fixed", at: "09:00", weekdays: [0, 6] })).toBeNull();
    expect(scheduleError({ kind: "interval", everyMinutes: 0 })).not.toBeNull();
    expect(scheduleError({ kind: "interval", everyMinutes: 1.5 })).not.toBeNull();
    expect(scheduleError({ kind: "interval", everyMinutes: 30 })).toBeNull();
    expect(scheduleError({ kind: "once", runAt: "2026-11-12T15:00:00+01:00" })).toBeNull();
    expect(scheduleError({ kind: "once", runAt: "2026-11-12T15:00:00" })).not.toBeNull(); // no offset: which zone?
    expect(scheduleError({ kind: "monthly", at: "09:00" })).not.toBeNull();
    expect(scheduleError(null)).not.toBeNull();
  });

  it("keeps only the fields its kind uses, and reads the old kinds as the new ones", () => {
    expect(normalizeSchedule({ kind: "fixed", at: "09:00", weekdays: [3, 1, 3], every: 2 })).toEqual({ kind: "fixed", at: "09:00", weekdays: [1, 3] });
    expect(normalizeSchedule({ kind: "fixed", at: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] })).toEqual({ kind: "fixed", at: "09:00" });
    expect(normalizeSchedule({ kind: "once", runAt: "2026-11-12T15:00:00+01:00" })).toEqual({ kind: "once", runAt: at("2026-11-12T14:00:00Z") });
    expect(normalizeSchedule({ kind: "daily", at: "09:00" })).toEqual({ kind: "fixed", at: "09:00" });
    expect(normalizeSchedule({ kind: "weekly", weekday: 1, at: "09:00" })).toEqual({ kind: "fixed", at: "09:00", weekdays: [1] });
    expect(normalizeSchedule({ kind: "hours", every: 6 })).toEqual({ kind: "interval", everyMinutes: 360 });
  });
});
