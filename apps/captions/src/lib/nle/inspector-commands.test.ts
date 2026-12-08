import { describe, expect, it } from "vitest";
import { cameraOf, fileCurveOf } from "./inspector-commands";

describe("cameraOf and fileCurveOf", () => {
  it("preserves the file-declared curve across manual curve, LUT, and none overrides, and restores it on 'file'", () => {
    const initial = { curve: "slog3", from: "file" as const, on: true };
    expect(fileCurveOf(initial)).toBe("slog3");

    // Manual curve override retains sourceCurve
    const manual = cameraOf(initial, "clog3");
    expect(manual).toEqual({ curve: "clog3", sourceCurve: "slog3", on: true });
    expect(fileCurveOf(manual)).toBe("slog3");

    // Switching from manual curve to a LUT still preserves sourceCurve
    const lut = cameraOf(manual, "lut_1234567890ab");
    expect(lut).toEqual({ lut: "lut_1234567890ab", sourceCurve: "slog3", on: true });
    expect(fileCurveOf(lut)).toBe("slog3");

    // Turning off via 'none' keeps the active camera entry with on: false and sourceCurve intact
    const off = cameraOf(lut, "none");
    expect(off).toEqual({ lut: "lut_1234567890ab", sourceCurve: "slog3", on: false });
    expect(fileCurveOf(off)).toBe("slog3");

    // Picking 'file' restores the original file-declared curve
    const restored = cameraOf(off, "file");
    expect(restored).toEqual({ curve: "slog3", from: "file", on: true });
    expect(fileCurveOf(restored)).toBe("slog3");
  });

  it("returns undefined fileCurveOf when the source never had a file-declared curve", () => {
    expect(fileCurveOf(undefined)).toBeUndefined();
    const userOnly = cameraOf(undefined, "vlog");
    expect(userOnly).toEqual({ curve: "vlog", on: true });
    expect(fileCurveOf(userOnly)).toBeUndefined();
    expect(cameraOf(userOnly, "none")).toEqual({ curve: "vlog", on: false });
    expect(cameraOf(userOnly, "file")).toBeUndefined();
  });
});
