import { describe, expect, it, vi } from "vitest";
import type { NavigateFunction } from "react-router";
import { leaveFor, openInWorkspace } from "./page-workspace";
import { useWorkspace } from "./workspace";

describe("leaveFor: where a page goes when the workspace changes", () => {
  it("a page of one thing goes to its tool's own page", () => {
    expect(leaveFor("/review/v1")).toBe("/review");
    expect(leaveFor("/workshop/sessions/s1")).toBe("/workshop");
    expect(leaveFor("/finals/p1")).toBe("/finals");
    expect(leaveFor("/editor/e1")).toBe("/editor");
    expect(leaveFor("/analyzer/accounts/a1")).toBe("/analyzer");
  });
  it("a tool's page with one thing open in its address goes to the plain page", () => {
    expect(leaveFor("/library", "?clip=c1")).toBe("/library");
    expect(leaveFor("/captions", "?clip=c1")).toBe("/captions");
    expect(leaveFor("/review", "?p=folder")).toBe("/review");
  });
  it("a tool's own page, a page of no workspace and a share link stay", () => {
    expect(leaveFor("/review")).toBeNull();
    expect(leaveFor("/")).toBeNull();
    expect(leaveFor("/settings/general")).toBeNull();
    expect(leaveFor("/r/token")).toBeNull();
    expect(leaveFor("/library/s/token")).toBeNull();
    expect(leaveFor("/clips/f/token")).toBeNull();
    expect(leaveFor("/reviewers")).toBeNull();
    expect(leaveFor("/record/r1")).toBeNull();
  });
  it("a plug-in's page of one workspace's things goes where the plug-in says, ahead of the tools", () => {
    const pages = [{ path: /^\/footage(\/|$)/, to: "/library" }, { path: /^\/editor\/plugged\//, to: "/editor/plugged" }];
    expect(leaveFor("/footage", "", pages)).toBe("/library");
    expect(leaveFor("/footage", "?clip=c1", pages)).toBe("/library");
    expect(leaveFor("/footage/c1", "", pages)).toBe("/library");
    expect(leaveFor("/editor/plugged/e1", "", pages)).toBe("/editor/plugged");
    // its own landing page stays; the other pages are the tools' as before
    expect(leaveFor("/editor/plugged", "", [{ path: /^\/editor\/plugged/, to: "/editor/plugged" }])).toBeNull();
    expect(leaveFor("/review/v1", "", pages)).toBe("/review");
    expect(leaveFor("/footage")).toBeNull();
  });
});

describe("openInWorkspace", () => {
  it("navigates before switching workspace, and preserves caller state alongside workspace", () => {
    const calls: string[] = [];
    const select = vi.fn(async (id: string | null) => {
      calls.push(`select:${id}`);
    });
    const prev = useWorkspace.getState();
    useWorkspace.setState({
      projects: [{ id: "ws-a", name: "A" }, { id: "ws-b", name: "B" }] as never,
      currentProjectId: "ws-a",
      select,
    });
    try {
      const navigate = ((to: string, opts?: { state?: unknown }) => {
        calls.push(`navigate:${to}:${JSON.stringify(opts?.state)}`);
      }) as unknown as NavigateFunction;

      openInWorkspace(navigate, "/record/rec-1", "ws-b", { state: { pick: [1] } });
      expect(calls).toEqual(['navigate:/record/rec-1:{"pick":[1],"workspace":"ws-b"}', "select:ws-b"]);

      // already in that workspace or unknown workspace: navigates without redundant select
      calls.length = 0;
      openInWorkspace(navigate, "/record/rec-1", "ws-a");
      openInWorkspace(navigate, "/record/rec-1", "ws-unknown");
      expect(select).toHaveBeenCalledTimes(1);
    } finally {
      useWorkspace.setState(prev);
    }
  });
});
