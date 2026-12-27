import { expect, it } from "vitest";
import { slotsBetween, openings, validTimes } from "./posting-times";
const sunday = { account: "ig", timezone: "America/New_York", revision: "", slots: [{ weekday: 0, time: "02:30" }] };
const iso = (at: number) => new Date(at).toISOString();

it("skips a missing hour without shifting later weeks and offers a repeated time once", () => {
  const dates = slotsBetween(sunday, Date.parse("2026-03-01T07:30Z"), Date.parse("2026-03-22T06:30Z"));
  expect(dates.map(iso)).toEqual(["2026-03-01T07:30:00.000Z", "2026-03-15T06:30:00.000Z"]);
  expect(slotsBetween({ ...sunday, slots: [{ weekday: 0, time: "01:30" }] }, Date.parse("2026-11-01"), Date.parse("2026-11-02"))).toHaveLength(1);
});
it("fills openings in order, skipping busy minutes and honoring the saved zone", () => {
  const busy = new Set([Date.parse("2026-03-02T02:00:09Z")]);
  const schedule = {
    ...sunday,
    slots: [
      { weekday: 0, time: "21:00" },
      { weekday: 0, time: "18:00" },
    ],
  };
  expect(openings(schedule, Date.parse("2026-03-01"), 3, new Set([...busy].map((at) => Math.floor(at / 60000)))).map(iso)).toEqual([
    "2026-03-01T23:00:00.000Z",
    "2026-03-08T22:00:00.000Z",
    "2026-03-09T01:00:00.000Z",
  ]);
});
it("refuses invalid weekly data", () => {
  expect(validTimes({ ...sunday, timezone: "no/such" })).toBe(false);
  expect(validTimes({ ...sunday, slots: sunday.slots.concat(sunday.slots) })).toBe(false);
  expect(validTimes({ ...sunday, slots: [{ weekday: 6, time: "24:00" }] })).toBe(false);
  expect(openings({ ...sunday, slots: [] }, Date.now(), 2, new Set())).toEqual([]);
});
