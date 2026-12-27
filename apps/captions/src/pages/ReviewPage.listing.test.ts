import { describe, expect, it } from "vitest";
import { reviewListing } from "./ReviewPage";

type A = Parameters<typeof reviewListing>[0] extends (infer L)[] | null ? L : never;
type P = Parameters<typeof reviewListing>[1][number];
const project = (id: string, name: string, createdAt: number): P => ({ id, name, createdAt });
const video = (id: string, name: string, updatedAt: number, projectId?: string, finished = false): A =>
  ({ id, name, projectId, createdAt: 0, updatedAt, versions: [], approval: { status: "none" }, done: finished ? { finished, at: 1 } : undefined }) as unknown as A;

// The server sends videos newest activity first: the fixtures are in that order.
const projects = [project("old", "Bath time tips", 1), project("new", "Rolling practice", 5), project("empty", "Attic", 9)];
const assets = [
  video("v1", "Crawl loose", 90),
  video("v2", "Bath clip", 80, "old"),
  video("v3", "Roll A", 70, "new", true),
  video("v4", "Roll B", 60, "new"),
  video("v5", "Zebra loose", 50),
  video("v6", "Done loose", 40, undefined, true),
  video("v7", "Orphan", 30, "gone"),
];
const names = (r: ReturnType<typeof reviewListing>) => [...r.projects.map((p) => `[${p.name}]`), ...(r.videos ?? []).map((v) => v.name)];

describe("Review's folders view listing", () => {
  it("a rejected video leaves In progress and Finished for Rejected, and stays in its project, last", () => {
    const out = (a: A): A => ({ ...a, approval: { status: "rejected" } }) as A;
    const list = assets.map((a) => (a.id === "v1" || a.id === "v4" || a.id === "v6" ? out(a) : a));
    const all = (at: Partial<Parameters<typeof reviewListing>[2]>) => names(reviewListing(list, projects, { done: false, q: "", sort: "recent", ...at }));
    expect(all({})).toEqual(["[Bath time tips]", "[Attic]", "Zebra loose", "Orphan"]);
    // a project whose videos are all finished or rejected is a finished one
    expect(all({ done: true })).toEqual(["[Rolling practice]"]);
    expect(all({ rejected: true })).toEqual(["Crawl loose", "Roll B", "Done loose"]);
    expect(all({ project: "new" })).toEqual(["Roll A", "Roll B"]);
    // a rejected one comes after the finished ones whatever its place in the list, so a range of cards on screen never takes it
    const swapped = assets.map((a) => (a.id === "v3" ? out({ ...a, done: undefined } as A) : a.id === "v4" ? ({ ...a, done: { finished: true, at: 1 } } as A) : a));
    expect(names(reviewListing(swapped, projects, { project: "new", done: false, q: "", sort: "recent" }))).toEqual(["Roll B", "Roll A"]);
    // a search of In progress does not bring one back
    expect(all({ q: "loose" })).toEqual(["Zebra loose"]);
  });

  it("Recent: projects by their newest video (an empty one by when it was made), then the loose videos as the server sent them", () => {
    expect(names(reviewListing(assets, projects, { done: false, q: "", sort: "recent" }))).toEqual([
      "[Bath time tips]", // newest video 80
      "[Rolling practice]", // newest video 70
      "[Attic]", // nothing inside: when it was made (9), and in progress
      "Crawl loose",
      "Zebra loose",
      "Orphan", // its project is gone: at the top level
    ]);
  });

  it("Name: A to Z, projects first", () => {
    expect(names(reviewListing(assets, projects, { done: false, q: "", sort: "name" }))).toEqual([
      "[Attic]",
      "[Bath time tips]",
      "[Rolling practice]",
      "Crawl loose",
      "Orphan",
      "Zebra loose",
    ]);
  });

  it("inside a project: its videos only, the finished ones last", () => {
    expect(names(reviewListing(assets, projects, { project: "new", done: false, q: "", sort: "recent" }))).toEqual(["Roll B", "Roll A"]);
  });

  it("matches a direct scan for tied activity, reopened videos and missing folders", () => {
    const list = [
      video("a", "Take 2", 1, "old"),
      video("b", "Take 10", 9, "new"),
      { ...video("c", "TAKE 2", 9, "old", true), versions: [{ createdAt: 2 } as A["versions"][number]] },
      video("d", "Take 1", 8, "old", true),
    ];
    const at = { done: false, q: "", sort: "recent" } as const;
    for (const folders of [projects, projects.slice(1), []]) {
      const members = (p: P) => list.filter((a) => a.projectId === p.id);
      const latest = (p: P) => Math.max(p.createdAt, ...members(p).map((a) => a.updatedAt ?? a.createdAt));
      const top = reviewListing(list, folders, at);
      expect(top.projects).toEqual([...folders].sort((x, y) => latest(y) - latest(x)));
      expect(top.videos).toEqual(list.filter((a) => a.id !== "d" && !folders.some((p) => p.id === a.projectId)));
      for (const p of projects) {
        expect(reviewListing(list, folders, { ...at, project: p.id }).videos).toEqual(folders.includes(p) ? members(p) : []);
      }
    }
    // The two equivalent names keep their server order. The manual mark on c predates its latest version.
    const sorted = reviewListing(list, projects, { ...at, project: "old", sort: "name" });
    expect(sorted.videos?.map((a) => a.id)).toEqual(["a", "c", "d"]);
  });

  it("a search at the top level finds videos inside projects too, and projects by name", () => {
    expect(names(reviewListing(assets, projects, { done: false, q: "bath", sort: "recent" }))).toEqual(["[Bath time tips]", "Bath clip"]);
    expect(names(reviewListing(assets, projects, { done: false, q: "roll", sort: "recent" }))).toEqual(["[Rolling practice]", "Roll B"]);
  });

  it("before the list is known there are no videos to show", () => {
    expect(reviewListing(null, projects, { done: false, q: "", sort: "recent" }).videos).toBeNull();
  });
});
