import { expect, it } from "vitest";
import { pageAbove } from "./history-depth";

it("with no page behind, Back goes up: from inside a tool to the tool's page, from there Home, and nowhere from Home", () => {
  const tools = ["/record", "/library?view=all", "/review"];
  expect(pageAbove("/record/r1", tools, "/")).toBe("/record");
  expect(pageAbove("/library/clip/7", tools, "/")).toBe("/library?view=all");
  expect(pageAbove("/record", tools, "/")).toBe("/");
  expect(pageAbove("/r/a-share-link", tools, "/")).toBe("/"); // under no tool: /review is not its start
  expect(pageAbove("/", tools, "/")).toBeNull();
});
