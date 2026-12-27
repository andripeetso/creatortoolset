// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { BROWSE_TOOLS, BROWSE_VIEWS, byName, defaultView, matches, pageView, persistDefaultView, resetDefaultViews } from "./views";

// Which view a tool's list opens in: a pick made on its page, else Settings → Appearance, else ours.

beforeEach(() => localStorage.clear());

describe("browse views", () => {

  it("setting a default in Appearance drops the page's pick, so the change shows", () => {
    localStorage.setItem("browse:view:editor", "list");
    persistDefaultView("editor", "grid");
    expect(defaultView("editor")).toBe("grid");
    expect(pageView("editor")).toBe("grid");
    expect(localStorage.getItem("browse:view:editor")).toBeNull();
    // ours again: nothing kept
    persistDefaultView("editor", "list");
    expect(localStorage.getItem("appearance:view:editor")).toBeNull();
  });

  it("reset puts every tool back to ours, the pages' picks too", () => {
    persistDefaultView("review", "list");
    localStorage.setItem("browse:view:notes", "grid");
    localStorage.setItem("cap-projects-view", "list");
    resetDefaultViews();
    for (const t of BROWSE_TOOLS) expect(pageView(t)).toBe(BROWSE_VIEWS[t].view);
  });

  it("searches across the supplied text", () => {
    expect(matches("  bath ", "Bath time tips")).toBe(true);
    expect(matches("", "anything")).toBe(true);
    expect(matches("roll", "Bath", undefined)).toBe(false);
  });

  it("orders numbers naturally and keeps equivalent names in input order", () => {
    const names = ["Take 10", "take 2", "TAKE 02", "Take 1", "Take 2"];
    expect(names.map((name) => ({ name })).sort(byName).map((x) => x.name)).toEqual(["Take 1", "take 2", "TAKE 02", "Take 2", "Take 10"]);
  });

  it("follows the current locale for punctuation and accents", () => {
    const rows = ["café", "cafe", "Cafe!", "cafe-2", "cafe 2", "cafe_2", "cafe.2"].map((name) => ({ name }));
    const expected = [...rows].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    expect(rows.sort(byName)).toEqual(expected);
  });
});
