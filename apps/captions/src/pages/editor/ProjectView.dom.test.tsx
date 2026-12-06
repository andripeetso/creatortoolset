// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Draft, Edit, Timeline } from "@contracts/editor";

// The edit's page: a version's card has one main button (Open timeline), then Review, Download and More, each named
// in full; a timeline cut by hand has no tabs, and nothing on it means nothing to send to Review.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fake = vi.hoisted(() => ({
  edits: {} as Record<string, Edit | Error>,
  project: { name: "Folder", ids: [] as string[] },
  draft: null as unknown as Draft,
  editable: true,
  retried: [] as Array<[string, number]>,
}));
vi.mock("@/lib/editor", async (orig) => ({
  ...(await orig<typeof import("@/lib/editor")>()),
  getEdit: async (id: string) => {
    const v = fake.edits[id];
    if (v instanceof Error) throw v;
    return v!;
  },
  retryJob: async (id: string, jobId: number) => {
    fake.retried.push([id, jobId]);
    const e = fake.edits[id] as Edit;
    const next = { ...e, jobs: e.jobs.map((j) => (j.id === jobId ? { ...j, state: "queued" as const, error: null } : j)) };
    fake.edits[id] = next;
    return next;
  },
}));
vi.mock("@/lib/auth", async (orig) => ({ ...(await orig<typeof import("@/lib/auth")>()), useMe: () => ({ username: "tiny" }), canChange: () => fake.editable }));
vi.mock("@/lib/thisMac", async (orig) => ({ ...(await orig<typeof import("@/lib/thisMac")>()), editorsOnMac: async () => [] }));
vi.mock("@/lib/setup", () => ({ confirmHeavy: async () => true, openToolSetup: () => {}, useWorkPrefs: Object.assign(() => null, { getState: () => ({ load: async () => {} }) }) }));
vi.mock("@/components/AppBar", () => ({ AppBar: ({ trail, children }: { trail: string; children: unknown }) => <header>{trail}{children as never}</header> }));
vi.mock("../EditorPage", async (orig) => ({ ...(await orig<typeof import("../EditorPage")>()), useProjectEdits: () => fake.project }));
const { useAuth } = await import("@/lib/auth");
const { clearLocalCache } = await import("@/lib/local-cache");
const { EditProjectPage, ProjectPage, editPipeline, shortEditName } = await import("./ProjectView");
useAuth.setState({ me: { username: "tiny", role: "admin", cloud: false, off: [] } });

const items = (n: number) => Array.from({ length: n }, (_, i) => ({ src: "ver_a", in: 0, len: 75, rec: i * 75 }) as never);
const tracks = (clips: number, voice = 0): Timeline["tracks"] => ({
  V1: { name: "Speaker", items: items(clips) },
  V2: { name: "B-roll", items: [] }, A1: { name: "Voice", items: items(voice) }, A2: { name: "Music", items: [] }, A3: { name: "Sound effects", items: [] },
});
const edit = (more: Partial<Edit>): Edit => ({
  id: "e1", name: "Tiny tumbles", createdBy: "tiny", createdAt: 0, updatedAt: 1, sources: [], last: null, workspaceId: "tiny", drafts: ["v1"], previews: {}, marks: {}, plans: [], lines: [],
  jobs: [], notes: [], eyeline: {}, flagDefs: [], flags: {}, brief: "", script: "", versions: 1, targetS: 0, ...more,
} as unknown as Edit);

let root: Root | undefined;
afterEach(async () => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  fake.editable = true;
  fake.retried = [];
  await clearLocalCache();
});

async function mount(node: React.ReactElement, url: string, clips: number, voice = 0) {
  await clearLocalCache();
  fake.draft = { timeline: { name: "v1", fps: 25, width: 1080, height: 1920, sources: {}, tracks: tracks(clips, voice), markers: [] }, notes: [], qa: { ok: true, notes: [], shared: [] }, filed: null } as unknown as Draft;
  vi.stubGlobal("fetch", async (u: string) => (String(u).endsWith("/drafts/v1") ? new Response(JSON.stringify(fake.draft)) : new Response(null, { status: 404 })));
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter initialEntries={[url]}>{node}</MemoryRouter>));
  await act(async () => new Promise<void>((done) => setTimeout(done, 0)));
  const named = (text: string) => [...host.querySelectorAll<HTMLElement>("a,button")].filter((x) => x.textContent?.trim() === text);
  return { host, named };
}

async function open(e: Edit, clips: number, voice = 0) {
  fake.edits = { [e.id]: e };
  return mount(<EditProjectPage id={e.id} />, `/editor/${e.id}`, clips, voice);
}

describe("the edit's page", () => {
  it("an edit the AI made: Open timeline is the card's main button, Send to Review is named in full, and its four tabs stand", async () => {
    const { host, named } = await open(edit({ plans: [{ name: "v1", title: "Short", lines: [] }] as never, jobs: [{ id: 1, kind: "analyze", variant: "", state: "done", attempts: 1, error: null }] }), 1);
    expect(named("Open timeline").map((a) => a.getAttribute("href"))).toEqual(["/editor/e1/v1"]);
    expect((named("Send to Review")[0] as HTMLButtonElement).disabled).toBe(false);
    expect(host.querySelector('[aria-label="Download"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="More"]')).not.toBeNull();
    expect([...host.querySelectorAll("nav button")].map((b) => b.textContent)).toEqual(["Script", "Media", "Brief", "Activity"]);
  });

  it("while a run works, the pipeline card projects real stages, collapses duplicate draft/cards-draw jobs, and keeps one Stop", async () => {
    const j = (id: number, kind: string, state: "done" | "running" | "queued" | "failed", variant = "", extra: Partial<Edit["jobs"][number]> = {}) => ({
      id, kind, variant, state, attempts: 1, error: null, ...extra,
    });
    const { host, named } = await open(
      edit({
        animation: "vox-paper",
        plans: [{ name: "v1", title: "Paper explainer", lines: [] }] as never,
        jobs: [
          j(1, "analyze", "done"),
          j(2, "script", "done"),
          j(3, "draft", "done"),
          j(4, "draft", "done", "v1"),
          j(5, "broll", "done", "v1"),
          j(6, "cards", "queued", "v1"),
          j(7, "cards-draw", "running", "v1", { progress: { device: "Mac Studio" } }),
        ],
      }),
      1,
    );
    expect(host.textContent).toContain("Rendering animations");
    expect(host.textContent).toContain("Step 5 of 7");
    expect(host.textContent).toContain("Mac Studio");
    expect([...host.querySelectorAll('[aria-label="Pipeline stages"] li')].map((li) => li.textContent)).toEqual([
      "Analyze", "Script", "Cut", "B-roll", "Animate", "Sound", "Preview",
    ]);
    expect(named("Stop")).toHaveLength(1);
  });

  it("handles in-place SQLite reruns, post-revision updates, pass-mode projections, and animation: null", async () => {
    const j = (id: number, kind: string, state: "done" | "running" | "queued" | "failed", variant = "", extra: Partial<Edit["jobs"][number]> = {}) => ({
      id, kind, variant, state, attempts: 1, error: null, ...extra,
    });

    // Full rerun: analyze updates in place to running while downstream rows remain done from run 1 -> downstream stages are upcoming, not done
    const rerun = edit({
      jobs: [
        j(1, "analyze", "running"),
        j(2, "script", "done"),
        j(3, "draft", "done", "v1"),
        j(4, "broll", "done", "v1"),
        j(5, "post", "done", "v1"),
        j(6, "preview", "done", "v1"),
        j(7, "file", "done", "v1"),
      ],
    });
    expect(editPipeline(rerun).map((s) => [s.label, s.state])).toEqual([
      ["Analyze", "active"],
      ["Script", "upcoming"],
      ["Cut", "upcoming"],
      ["B-roll", "upcoming"],
      ["Sound", "upcoming"],
      ["Preview", "upcoming"],
    ]);

    // Targeted revision: while revise runs, shows Revise -> Sound -> Preview; once revise finishes and post updates in-place BEFORE file:done, panel stays up with Stop
    const revising = edit({
      jobs: [j(1, "analyze", "done"), j(2, "script", "done"), j(3, "draft", "done", "v1"), j(4, "post", "done", "v1"), j(5, "file", "done", "v1"), j(6, "revise", "running", "v1")],
    });
    expect(editPipeline(revising).map((s) => [s.label, s.state])).toEqual([
      ["Revise", "active"],
      ["Sound", "upcoming"],
      ["Preview", "upcoming"],
    ]);
    const postRevise = await open(
      edit({
        id: "e-post-revise",
        jobs: [j(1, "analyze", "done"), j(2, "script", "done"), j(3, "draft", "done", "v1"), j(4, "post", "running", "v1"), j(5, "file", "done", "v1"), j(6, "revise", "done", "v1")],
      }),
      1,
    );
    expect(postRevise.host.textContent).toContain("Post-processing");
    expect(postRevise.named("Stop")).toHaveLength(1);
    expect(editPipeline(fake.edits["e-post-revise"] as Edit).find((s) => s.label === "Preview")?.state).toBe("upcoming");

    // Pass mode: Pass 1 does not project unreached B-roll, animation: null suppresses style animation, and a failed preview beats passes.waiting
    const pass1 = edit({
      animation: null,
      style: { name: "Passy", passes: true, animation: "vox" } as never,
      passes: { waiting: false, next: "broll" },
      jobs: [j(1, "analyze", "done"), j(2, "script", "done"), j(3, "draft", "done", "v1"), j(4, "post", "running", "v1")],
    });
    expect(editPipeline(pass1).map((s) => s.label)).toEqual(["Analyze", "Script", "Cut", "Sound", "Preview"]);

    act(() => root?.unmount());
    document.body.innerHTML = "";
    const passFailed = await open(
      edit({
        id: "e-pass-fail",
        style: { name: "Passy", passes: true } as never,
        passes: { waiting: true, next: "broll" },
        jobs: [j(1, "analyze", "done"), j(2, "script", "done"), j(3, "draft", "done", "v1"), j(4, "preview", "failed", "v1", { error: "Render crashed" })],
      }),
      1,
    );
    expect(passFailed.host.textContent).toContain("Preview failed");
    expect(passFailed.host.textContent).toContain("Render crashed");
    expect(passFailed.host.textContent).not.toContain("Next pass");
    expect(passFailed.named("Retry")).toHaveLength(1);
  });

  it("handles waiting look sheets, stopped runs with Resume, multi-version runs, and multi-edit de-duplication", async () => {
    const j = (id: number, kind: string, state: "done" | "running" | "queued" | "failed", variant = "", extra: Partial<Edit["jobs"][number]> = {}) => ({
      id, kind, variant, state, attempts: 1, error: null, ...extra,
    });

    // Look sheet waiting: never pretends to be "queued"
    const sheet = await open(
      edit({
        animation: "vox",
        jobs: [j(1, "analyze", "done"), j(2, "cards", "queued", "v1", { sheet: { at: 42 } })],
      }),
      1,
    );
    expect(sheet.host.textContent).toContain("Review look sheet");
    expect(sheet.host.textContent).not.toContain("Queued");

    // Stopped run: stays visible with Resume, queuing cards-draw BEFORE cards and retrying all stopped versions
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const stopped = await open(
      edit({
        id: "e-stop",
        sources: ["ver_a"],
        animation: "vox",
        jobs: [
          j(1, "analyze", "done"),
          j(2, "script", "done"),
          j(3, "cards", "failed", "v1", { error: "Stopped" }),
          j(4, "cards-draw", "failed", "v1", { error: "Stopped" }),
          j(5, "broll", "failed", "v2", { error: "Stopped" }),
        ],
      }),
      1,
    );
    expect(stopped.host.textContent).toContain("Stopped at");
    expect(stopped.named("Resume")).toHaveLength(1);
    await act(async () => stopped.named("Resume")[0]!.click());
    await act(async () => new Promise<void>((done) => setTimeout(done, 0)));
    expect(fake.retried).toEqual([["e-stop", 4], ["e-stop", 3], ["e-stop", 5]]);

    // Multi-version concurrent run shows per-version rows instead of duplicate pills
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const multi = await open(
      edit({
        id: "e-multi",
        drafts: ["v1", "v2"],
        plans: [
          { name: "v1", title: "Short hook", lines: [] },
          { name: "v2", title: "Full story", lines: [] },
        ] as never,
        jobs: [
          j(1, "analyze", "done"),
          j(2, "script", "done"),
          j(3, "draft", "done"),
          j(4, "broll", "running", "v1"),
          j(5, "broll", "queued", "v2"),
        ],
      }),
      1,
    );
    expect(multi.host.textContent).toContain("Making 2 versions");
    expect(multi.host.textContent).toContain("Short hook");
    expect(multi.host.textContent).toContain("Full story");

    // Multi-edit project: shown edit does not duplicate Stop in ProjectEditBanners
    act(() => root?.unmount());
    document.body.innerHTML = "";
    fake.edits = {
      a: edit({ id: "a", name: "Folder – Cut A", drafts: [], jobs: [j(1, "analyze", "running")] }),
      b: edit({ id: "b", name: "Folder – Cut B", drafts: [], jobs: [j(2, "analyze", "done")] }),
    };
    fake.project = { name: "Folder", ids: ["a", "b"] };
    const proj = await mount(<ProjectPage folder="f1" />, "/editor/p/f1", 1);
    expect(proj.named("Stop")).toHaveLength(1);
  });

  it("a timeline cut by hand with nothing on it: no tabs, nothing to send to Review, and the picture's place opens the timeline", async () => {
    const { host, named } = await open(edit({ handMade: true }), 0);
    expect((named("Send to Review")[0] as HTMLButtonElement).disabled).toBe(true);
    expect(host.querySelector("nav")).toBeNull();
    expect(host.querySelector('[aria-label="Open timeline of v1"]')?.getAttribute("href")).toBe("/editor/e1/v1");
    expect(host.querySelector('[aria-label="Voice enhancer"]')).toBeNull();
  });

  it("a timeline cut by hand with a voice clip: its voice is set under its versions, with no Media tab", async () => {
    const { host } = await open(edit({ handMade: true }), 1, 1);
    expect(host.querySelector('[aria-label="Voice enhancer"]')).not.toBeNull();
    expect(host.querySelector("nav")).toBeNull();
  });

  it("a timeline cut by hand with finished jobs: Activity shows with no Run again button", async () => {
    const { host, named } = await open(edit({ handMade: true, sources: ["ver_a"], jobs: [{ id: 1, kind: "preview", variant: "v1", state: "done", attempts: 1, error: null }] }), 1);
    expect([...host.querySelectorAll("nav button")].map((b) => b.textContent)).toEqual(["Activity"]);
    expect(named("Run again")).toEqual([]);
  });

  it("a project folder with a hand-made edit first: the edit switcher stays up so another edit's tabs can be opened", async () => {
    fake.edits = {
      hand: edit({ id: "hand", name: "Manual cut", handMade: true }),
      ai: edit({ id: "ai", name: "AI cut", jobs: [{ id: 1, kind: "analyze", variant: "", state: "done", attempts: 1, error: null }] }),
    };
    fake.project = { name: "Mixed", ids: ["hand", "ai"] };
    const { host } = await mount(<ProjectPage folder="f1" />, "/editor/p/f1", 1);
    const chip = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
    expect(chip("Manual cut")).toBeDefined();
    expect(chip("AI cut")).toBeDefined();
    await act(async () => chip("AI cut")!.click());
    await act(async () => new Promise<void>((done) => setTimeout(done, 0)));
    expect([...host.querySelectorAll("nav button")].map((b) => b.textContent)).toEqual(["Script", "Media", "Brief", "Activity"]);
  });

  it("a project folder with several 1-version edits lays every card side by side in one shared grid with trimmed labels", async () => {
    fake.edits = {
      a: edit({ id: "a", name: "Son's café corner – 1:30", plans: [{ name: "v1", title: "Long cut", lines: [] }] as never, costUsd: 0.31 }),
      b: edit({ id: "b", name: "Son's café corner – 45 s", plans: [{ name: "v1", title: "Mid cut", lines: [] }] as never, costUsd: 0.33 }),
      c: edit({ id: "c", name: "Son's café corner – 30 s", plans: [{ name: "v1", title: "Short cut", lines: [] }] as never }),
    };
    fake.project = { name: "Son's café corner", ids: ["a", "b", "c"] };
    const { host } = await mount(<ProjectPage folder="f1" />, "/editor/p/f1", 1);
    const grids = host.querySelectorAll("[data-project-cards]");
    expect(grids).toHaveLength(1);
    const cards = [...grids[0]!.querySelectorAll("article")];
    expect(cards.map((el) => el.getAttribute("aria-label"))).toEqual(["Long cut", "Mid cut", "Short cut"]);
    expect([...grids[0]!.querySelectorAll("a[href^='/editor/']")].filter((a) => !a.getAttribute("href")!.endsWith("/v1")).map((a) => a.textContent)).toEqual(["1:30", "45 s", "30 s"]);
    expect(shortEditName("Cafeteria", "Cafe")).toBe("Cafeteria");
  });

  it("shows load errors in single-edit and multi-edit project folders instead of blank placeholders", async () => {
    fake.edits = { broken1: new Error("Could not load edit") };
    fake.project = { name: "Broken", ids: ["broken1"] };
    const single = await mount(<ProjectPage folder="f2" />, "/editor/p/f2", 1);
    expect(single.host.textContent).toContain("Could not load edit");

    act(() => root?.unmount());
    document.body.innerHTML = "";
    fake.edits = {
      ok1: edit({ id: "ok1", name: "Broken – Good", plans: [{ name: "v1", title: "Good cut", lines: [] }] as never }),
      broken2: new Error("Edit not found"),
    };
    fake.project = { name: "Broken", ids: ["ok1", "broken2"] };
    const multi = await mount(<ProjectPage folder="f3" />, "/editor/p/f3", 1);
    expect(multi.host.textContent).toContain("Edit not found");
  });

  it("a failed or needs-key version step shows Retry on the card (plus Open Settings for missing keys), hidden when read-only", async () => {
    const { host, named } = await open(
      edit({ jobs: [{ id: 7, kind: "critique", variant: "v1", state: "failed", attempts: 1, error: "Preview failed" }] }),
      1,
    );
    expect(host.textContent).toContain("Check the cut: Preview failed");
    const retry = named("Retry");
    expect(retry).toHaveLength(1);
    await act(async () => retry[0]!.click());
    await act(async () => new Promise<void>((done) => setTimeout(done, 0)));
    expect(fake.retried).toEqual([["e1", 7]]);
    expect(host.textContent).not.toContain("Preview failed");

    act(() => root?.unmount());
    document.body.innerHTML = "";
    const key = await open(
      edit({ id: "e2", jobs: [{ id: 8, kind: "broll", variant: "v1", state: "needs_key", attempts: 1, error: "Add a key in Settings → API keys" }] }),
      1,
    );
    expect(key.named("Open Settings").map((a) => a.getAttribute("href"))).toEqual(["/settings/keys"]);
    expect(key.named("Retry")).toHaveLength(1);

    act(() => root?.unmount());
    document.body.innerHTML = "";
    fake.editable = false;
    const ro = await open(
      edit({ id: "e3", jobs: [{ id: 9, kind: "critique", variant: "v1", state: "failed", attempts: 1, error: "Preview failed" }] }),
      1,
    );
    expect(ro.named("Retry")).toEqual([]);
  });

  it("hides stale downstream failures, lookaway, and disabled stages while an upstream rebuild is queued, failed, or stopped", async () => {
    const j = (id: number, kind: string, state: "done" | "running" | "queued" | "failed", variant = "", extra: Partial<Edit["jobs"][number]> = {}) => ({
      id, kind, variant, state, attempts: 1, error: null, ...extra,
    });
    const staleRebuild = edit({
      id: "e-rebuild",
      animation: null,
      drafts: ["v1", "v2"],
      plans: [
        { name: "v1", title: "Receipt Shock Hook", lines: [] },
        { name: "v2", title: "Toyota Engine Hook", lines: [] },
      ] as never,
      jobs: [
        j(1, "analyze", "queued"),
        j(2, "script", "done"),
        j(3, "draft", "done"),
        j(4, "draft", "done", "v1"),
        j(5, "broll", "done", "v1"),
        j(6, "lookaway", "done", "v1"),
        j(7, "cards", "done", "v1"),
        j(8, "post", "done", "v1"),
        j(9, "sound", "done", "v1"),
        j(10, "preview", "failed", "v1", { error: "Video is 0.2 s short" }),
      ],
    });
    expect(editPipeline(staleRebuild).map((s) => [s.label, s.state])).toEqual([
      ["Analyze", "active"],
      ["Script", "upcoming"],
      ["Cut", "upcoming"],
      ["B-roll", "upcoming"],
      ["Sound", "upcoming"],
      ["Preview", "upcoming"],
    ]);

    const { host, named } = await open(staleRebuild, 1);
    expect(host.textContent).toContain("Queued · Analyze");
    expect(host.textContent).toContain("Preview renders after Analyze");
    expect(host.textContent).not.toContain("Video is 0.2 s short");
    expect(host.textContent).not.toContain("lookaway");
    expect(named("Retry")).toEqual([]);
    expect((named("Send to Review")[0] as HTMLButtonElement).disabled).toBe(true);

    // If Analyze itself fails during the rebuild, the panel and cards report Analyze — not the stale run-1 Preview error
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const failedAnalyze = await open(
      edit({
        ...staleRebuild,
        id: "e-rebuild-fail",
        jobs: [j(1, "analyze", "failed", "", { error: "Footage missing" }), ...staleRebuild.jobs.slice(1)],
      }),
      1,
    );
    expect(failedAnalyze.host.textContent).toContain("Analyze failed");
    expect(failedAnalyze.host.textContent).toContain("Footage missing");
    expect(failedAnalyze.host.textContent).not.toContain("Video is 0.2 s short");
    expect(failedAnalyze.named("Retry")).toHaveLength(1);

    // If Analyze is stopped, Resume only retries Analyze and never surfaces run-1's failed Preview
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const stoppedAnalyze = await open(
      edit({
        ...staleRebuild,
        id: "e-rebuild-stop",
        jobs: [j(1, "analyze", "failed", "", { error: "Stopped" }), ...staleRebuild.jobs.slice(1)],
      }),
      1,
    );
    expect(stoppedAnalyze.host.textContent).toContain("Stopped at Analyze");
    expect(stoppedAnalyze.host.textContent).not.toContain("Video is 0.2 s short");
    await act(async () => stoppedAnalyze.named("Resume")[0]!.click());
    await act(async () => new Promise<void>((done) => setTimeout(done, 0)));
    expect(fake.retried).toEqual([["e-rebuild-stop", 1]]);

    // Targeted per-variant rerun suppresses that variant's stale preview failure without hiding another variant's live failure
    const targeted = edit({
      jobs: [
        j(1, "analyze", "done"),
        j(2, "script", "done"),
        j(3, "draft", "done"),
        j(4, "broll", "running", "v1"),
        j(5, "preview", "failed", "v1", { error: "Video is 0.2 s short" }),
        j(6, "preview", "failed", "v2", { error: "Frame could not be read" }),
      ],
    });
    expect(editPipeline(targeted).map((s) => [s.label, s.state])).toEqual([
      ["Analyze", "done"],
      ["Script", "done"],
      ["Cut", "done"],
      ["B-roll", "active"],
      ["Sound", "upcoming"],
      ["Preview", "failed"],
    ]);
  });
});
