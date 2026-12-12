import { describe, expect, it } from "vitest";
import { firstDestination, firstTask } from "./first-task";
import { providerIssue, type ProviderInstance } from "./providers";

describe("first projects", () => {
  it("accepts durable references, drops arbitrary data and only builds local links", () => {
    const edit = firstTask({ kind: "edit", id: "clip-1", draft: "v1", file: "not stored" });
    expect(edit).toEqual({ kind: "edit", id: "clip-1", draft: "v1" });
    expect(firstDestination(edit!)).toBe("/editor/clip-1/v1?first=1");
    expect(firstTask({ kind: "write", id: "../home" })).toBeNull();
    expect(firstTask({ kind: "edit", id: "1" })).toBeNull();
    for (const kind of ["own", "social", "account", "agents", "connect"]) {
      expect(firstDestination(firstTask({ kind })!)).toBe("/?setup=" + kind + "&alone=1&first=1");
    }
  });

  it("uses the selected model, live computer and latest successful check", () => {
    const i = { enabled: true, driver: "claude", device: "here" } as ProviderInstance;
    const check = { model: "one", ok: true, at: 1, ms: 2 };
    expect(providerIssue(i, { online: false }, check)).toMatch(/offline/);
    expect(providerIssue(i, { online: true }, undefined)).toMatch(/Check/);
    expect(providerIssue(i, { online: true }, check, "two")).toMatch(/Check/);
    expect(providerIssue(i, { online: true }, { ...check, ok: false })).toMatch(/failed/);
    expect(providerIssue(i, { online: true }, { ...check, note: "Resets at noon" })).toBe("Resets at noon");
    expect(providerIssue(i, { online: true }, check, "one")).toBeNull();
  });
});
