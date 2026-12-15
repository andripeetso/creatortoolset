import { expect, it } from "vitest";
import { parseMockupStyle, presetNames, resolveStyle, savedStyle, shuffleStyle } from "./carousel-style";

it("always shuffles to a different palette and typeface and remembers the result", () => {
  for (const name of presetNames) {
    expect(savedStyle(name)).toBe(name);
    const current = resolveStyle(name);
    const result = shuffleStyle(current);
    expect(result.accent).not.toBe(current.accent);
    expect(result.face).not.toBe(current.face);
    expect(savedStyle(JSON.stringify(result))).toEqual(result);
  }
});

it("only accepts known styling choices and readable colours", () => {
  const style = resolveStyle("Punch");
  expect(parseMockupStyle({ ...style, text: "Replace the headline", html: "<p />" })).toEqual(style);
  for (const patch of [{ ink: style.paper }, { accent: "url(/image)" }, { motif: "unknown" }, { face: "other" }]) {
    expect(() => parseMockupStyle({ ...style, ...patch })).toThrow();
  }
  expect(savedStyle("not a style")).toBe("Paper");
});
