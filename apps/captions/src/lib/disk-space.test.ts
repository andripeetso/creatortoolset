import { expect, it } from "vitest";
import { diskWarning } from "./disk-space";

it("warns for either volume, and only once for a common system and data disk", () => {
  expect(diskWarning({})).toBeUndefined();
  expect(diskWarning({ system: 20e9, data: 200e9 })).toBeUndefined();
  expect(diskWarning({ system: 20e9, data: 3e9 })).toBe("Data disk · 3.0 GB free");
  expect(diskWarning({ system: 0, data: 25e9 })).toBe("System disk · 0.0 GB free");
  expect(diskWarning({ system: 1e9, data: 2e9 })).toContain("1.0 GB and 2.0 GB");
  expect(diskWarning({ system: 1e9, data: 1e9, same: true })).toBe("System and data disk · 1.0 GB free");
  expect(diskWarning({ system: 20e9, data: 19.9e9, same: true })).toBe("System and data disk · 19.9 GB free");
  expect(diskWarning({ system: 20e9, data: 20e9, same: true })).toBeUndefined();
});
