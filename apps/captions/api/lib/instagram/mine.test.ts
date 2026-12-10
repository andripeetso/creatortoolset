import { describe, expect, it } from "vitest";
import { accountOwnsPost, nextMineFlags, postInProject } from "./mine";

const a = (id: string, mine?: boolean) => ({ id, owner: "alex", mine });

describe("nextMineFlags", () => {

  it("is a no-op when the flag is already right", () => {
    expect(nextMineFlags([a("1", true), a("2")], "alex", "1")).toEqual([]);
  });
});

describe("postInProject", () => {
  const mine = { id: "mine", username: "TinyAcrobatics" };
  const own = { accountId: "mine", creator: { username: "tinyacrobatics" }, projectId: "other" };
  const competitor = { accountId: "comp", creator: { username: "coach" }, projectId: "puppy" };

  it("keeps own posts visible in every project", () => {
    expect(postInProject(own, "puppy", { mine })).toBe(true);
    expect(postInProject(own, "other", { mine })).toBe(true);
  });

  it("hides competitor posts from other projects", () => {
    expect(postInProject(competitor, "puppy", { mine })).toBe(true);
    expect(postInProject(competitor, "other", { mine })).toBe(false);
  });

  it("when focusing a competitor, stays project-scoped", () => {
    expect(postInProject(competitor, "other", { focus: { id: "comp", username: "coach" } })).toBe(false);
    expect(accountOwnsPost({ id: "comp", username: "coach" }, competitor)).toBe(true);
  });
});
