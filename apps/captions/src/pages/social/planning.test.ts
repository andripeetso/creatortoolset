import { expect, it } from "vitest";
import type { CalendarPost } from "@contracts/social";
import { calendarKind, trialReleases, fillSlots, mergeHistory, trialDetails, trialRates, usualTimes } from "./planning";

const at = (day: string) => +new Date("2032-" + day);
const post = (day: string, account = "ig", state: CalendarPost["state"] = "scheduled"): CalendarPost => ({
  account,
  state,
  at: at(day),
  revision: "r",
  id: day,
  handle: "tiny",
  platform: "instagram",
  versionId: "v",
  itemId: "i",
  label: "Roll",
  title: "Tiny rolls",
  caption: "",
});

it("fills eight posts over four local days across the month boundary", () => {
  expect(fillSlots("2032-01-30", ["18:00", "08:00"], 8, [], "ig", at("01-30T07:59"))).toEqual(
    ["01-30", "01-31", "02-01", "02-02"].flatMap((d) => [at(d + "T08:00"), at(d + "T18:00")]),
  );
});

it("skips elapsed times and occupied minutes on this account only", () => {
  const posts = [post("01-01T18:00:30"), post("01-02T08:00", "fb"), post("01-02T18:00", "ig", "cancelled")];
  expect(fillSlots("2032-01-01", ["08:00", "18:00"], 2, posts, "ig", at("01-01T08:00"))).toEqual([at("01-02T08:00"), at("01-02T18:00")]);
  expect(fillSlots("2032-01-01", [""], 1, [], "ig", at("01-01T06:00"))).toEqual([]);
});

it("suggests repeated scheduled times only, ignoring cancellations and one-off posts", () => {
  expect(
    usualTimes(
      [
        post("01-01T08:00", "ig", "done"),
        post("01-02T08:00"),
        post("01-03T09:00"),
        post("01-04T09:00", "ig", "cancelled"),
        post("01-05T09:00", "fb"),
        { ...post("01-06T09:00", "ig", "done"), revision: undefined },
      ],
      "ig",
    ),
  ).toEqual(["08:00"]);
});

it("compares saves and shares per thousand reached, preserving missing and zero values", () => {
  expect(trialRates({ id: "one", reach: 1200, saved: 10, shares: 0 })).toMatchObject({ saveRate: 8.3, shareRate: 0 });
  expect(trialRates({ id: "two", reach: 0, saved: 3 }).saveRate).toBeUndefined();
  expect(trialRates({ id: "three", reach: 900 }).shareRate).toBeUndefined();
});

it("interprets daily slots in the chosen zone across midnight and skips a missing hour", () => {
  const now = Date.parse("2032-01-02T01:00Z");
  expect(fillSlots("2032-01-01", ["20:00"], 1, [], "ig", now, "America/Costa_Rica")).toEqual([Date.parse("2032-01-02T02:00Z")]);
  expect(fillSlots("2026-03-08", ["02:30"], 1, [], "ig", Date.parse("2026-03-08T05:00Z"), "America/New_York")).toEqual([
    Date.parse("2026-03-09T06:30Z"),
  ]);
});

it("only enriches published trials from the same account and keeps missing checks unknown", () => {
  const trial = { ...post("01-30T08:00", "ig", "done"), trial: "auto" as const, mediaId: "42" };
  const imported = { ...trial, account: "other", instagram: { kind: "Released trial" as const },
    trialStatus: { released: true, crossposted: false } };
  const [local] = mergeHistory([trial], [imported]);
  expect(trialDetails(local!)).toEqual(["Instagram release unknown", "Facebook via Instagram · Unknown"]);
  const [released] = mergeHistory([trial], [{ ...imported, account: "ig" }]);
  expect(calendarKind(released!)).toBe("Public");
  expect(trialDetails(released!)).toEqual(["Public on Instagram", "Not shared to Facebook through Instagram"]);
  expect(mergeHistory([{ ...trial, state: "scheduled" }], [])[0]?.trialStatus).toBeUndefined();
});

it("keeps a likely trial distinct from a confirmed release when Facebook sharing is unknown", () => {
  const imported = { ...post("01-30T08:00", "ig", "done"), instagram: { kind: "Likely trial" as const },
    trialStatus: { released: false } };
  expect(trialReleases(imported)).toMatchObject([
    { platform: "instagram", label: "Likely trial", active: false },
    { platform: "facebook", label: "Unknown", active: undefined },
  ]);
});
