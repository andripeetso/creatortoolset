// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { readerLine } from "./ScanStatus";

const folder = { name: "Footage", folder: "f", computer: "Tiny Mac" };

it("distinguishes a requested scan, live counts and a disconnected drive", () => {
  expect(readerLine({ ...folder, requested: 1 })).toContain("Scan requested");
  const progress = { ...folder, started: 2, updated: 3, found: 10, failed: 1, counts: { known: 3, indexed: 2, excluded: 3, settling: 1 } };
  expect(readerLine(progress)).toBe("Reading Footage on Tiny Mac · 10 found · 3 already known · 2 indexed · 3 excluded · 1 waiting for files to finish copying · 1 problem");
  expect(readerLine({ ...progress, access: "disk_away" })).toBe("Connect the drive with Footage to Tiny Mac");
  expect(readerLine({ ...folder, updated: 4, finished: 4, found: 10 })).toBe("Footage · 10 files checked on Tiny Mac");
});
