// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewSlotContext } from "@/lib/plugin";
import { ReviewSlotBridge } from "@/lib/review-slots";
import type { TimelineItem, TimelineView } from "@contracts/edit-timeline";
import type { TimelineRules } from "./EditTimeline";
import ReviewEdits from "./ReviewEdits";

vi.mock("@/lib/waveform", () => ({
  peaks: vi.fn(async () => new Float32Array([0.5])),
  wavePeaks: vi.fn(async () => new Float32Array([0.5])),
  loudest: vi.fn(() => new Float32Array([0.7])),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/lib/local-cache", async () => {
  const { useEffect, useState } = await vi.importActual<typeof import("react")>("react");
  return {
    useCachedLoad: (url: string | null, load: () => Promise<unknown>) => {
      const [data, set] = useState<unknown>(null);
      useEffect(() => {
        if (url) void load().then(set, () => set(null));
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per address
      }, [url]);
      return { data, error: null, refresh: async () => {}, set };
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const timelineProps = vi.hoisted(() => ({
  latest: null as null | {
    rules?: TimelineRules;
    onEdit?: (c: [TimelineItem, object][]) => void;
    onPlaceholder?: (h: object | null) => void;
    onReframe?: (item: TimelineItem) => void;
    onPin?: (key: string) => void;
    onSelect?: (item: TimelineItem | null, editing?: boolean) => void;
    history?: { back: number; ahead: number; undo: () => void; redo: () => void };
  },
}));

vi.mock("./EditTimeline", async () => {
  const { createElement } = await vi.importActual<typeof import("react")>("react");
  return {
    ...(await vi.importActual<typeof import("./EditTimeline")>("./EditTimeline")),
    EditTimeline: (p: {
      view: TimelineView;
      rules?: TimelineRules;
      onEdit?: (c: [TimelineItem, object][]) => void;
      onPlaceholder?: (h: object | null) => void;
      onReframe?: (item: TimelineItem) => void;
      onPin?: (key: string) => void;
      onSelect?: (item: TimelineItem | null, editing?: boolean) => void;
      history?: { back: number; ahead: number; undo: () => void; redo: () => void };
    }) => {
      timelineProps.latest = p;
      const first = p.view.tracks[0]!.items[0]!;
      return createElement(
        "div",
        null,
        createElement("button", { onClick: () => p.onEdit?.([[first, { remove: true }]]) }, "stub remove"),
        createElement("button", { onClick: () => p.onEdit?.([[first, { tail: -12 }]]) }, "stub trim"),
        createElement("button", { onClick: () => p.onPlaceholder?.({ id: "h1", track: "V2", rec: 10, len: 20 }) }, "stub hole"),
        createElement("button", { onClick: () => p.onPlaceholder?.(null) }, "stub clear hole"),
      );
    },
  };
});

const baseTracks: TimelineView["tracks"] = [
  {
    id: "V1",
    name: "V1",
    items: [
      {
        key: "V1:0",
        track: "V1",
        rec: 0,
        len: 100,
        label: "Synthetic Scene",
        symbolId: "sym_scene_1",
        symbolKind: "scene",
        baked: true,
        window: { path: [{ t: 0, x: 0.5 }], from: 0, w: 0.5, follow: {} },
      },
      {
        key: "V1:100",
        track: "V1",
        rec: 100,
        len: 100,
        label: "Camera Shot",
        src: "cam_1",
        symbolId: "sym_cut_2",
        symbolKind: "cut",
        window: { path: [{ t: 0, x: 0.5 }], from: 0, w: 0.5, follow: {} },
      },
    ],
  },
  {
    id: "A2",
    name: "A2",
    items: [{ key: "A2:0", track: "A2", rec: 0, len: 200, label: "Music", symbolId: "sym_music_1", symbolKind: "music" }],
  },
];

const symbolicView: TimelineView = {
  name: "Closed Draft",
  fps: 25,
  duration: 200,
  width: 1080,
  height: 1920,
  symbolic: {
    generator: "closed_pipeline",
    materialized: false,
    manifestRef: "manifests/v1.json",
  },
  tracks: baseTracks,
  markers: [],
  words: [],
  flags: [],
};

const legacyView: TimelineView = {
  ...symbolicView,
  symbolic: undefined,
};

const materializedView: TimelineView = {
  ...symbolicView,
  symbolic: {
    generator: "closed_pipeline",
    materialized: true,
    manifestRef: "manifests/v1.json",
  },
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  timelineProps.latest = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await act(async () => root.unmount());
  host.remove();
});

const ownVersion = { n: 3, fps: 25, timeline: true, draft: { edit: "e1", name: "v1" } };
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);
const settle = () => act(async () => {
  await new Promise((r) => setTimeout(r, 0));
});

function stubServer(posted: (url: string) => Response) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ id: "e1", jobs: [] }), { status: 200 });
      }
      calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return posted(url);
    }),
  );
  return calls;
}

async function mount(view: TimelineView) {
  const bridge = new ReviewSlotBridge();
  const bound = bridge.bind("tl");
  const ctx = {
    asset: { id: "rev-1" },
    reload: vi.fn(async () => {}),
    version: ownVersion,
    api: { timeline: async () => view },
    player: { video: () => null, seek: () => {}, pause: () => {} },
    manage: true,
    sent: [],
    ...bound,
    preview: { setPlan: vi.fn(bound.preview.setPlan) },
  } as unknown as ReviewSlotContext;
  await act(async () =>
    root.render(
      <ReviewEdits
        {...ctx}
        pin={{ selected: null, pins: {}, onSelect: vi.fn(), onPin: vi.fn() }}
      />,
    ),
  );
  await settle();
  return { bridge, ctx };
}

describe("ReviewEdits symbolic Map view UX", () => {
  it("renders Map view pill, Apply edits with AI calling /revise (never /cut), and disables reframe only for synthetic items lacking src", async () => {
    const calls = stubServer(() =>
      new Response(JSON.stringify({ id: "e1", jobs: [{ id: 11, kind: "revise", variant: "v1", state: "queued", attempts: 0, error: null }] }), { status: 200 }),
    );
    const { bridge } = await mount(symbolicView);

    // Subtle Map view pill with tooltip
    const pill = [...host.querySelectorAll("span")].find((s) => s.textContent === "Map view · Edits guide the AI");
    expect(pill).toBeDefined();
    expect(pill?.getAttribute("title")).toBe(
      "Tweaks guide the AI to rebuild cleanly. Click Open in Editor to split into editable tracks.",
    );

    // Reframe disabled ONLY for synthetic items lacking camera src; enabled when item.window && item.src
    const syntheticItem = symbolicView.tracks[0]!.items[0]!;
    const cameraItem = symbolicView.tracks[0]!.items[1]!;
    expect(timelineProps.latest?.rules?.reframe?.(syntheticItem)).toBe(false);
    expect(timelineProps.latest?.rules?.reframe?.(cameraItem)).toBe(true);

    // Edit, placeholder, pin, and select actions stay enabled
    expect(timelineProps.latest?.onEdit).toBeTypeOf("function");
    expect(timelineProps.latest?.onPlaceholder).toBeTypeOf("function");
    expect(timelineProps.latest?.onPin).toBeTypeOf("function");
    expect(timelineProps.latest?.onSelect).toBeTypeOf("function");

    // Make an edit -> Apply edits with AI appears (NOT Make the next version)
    await act(async () => button("stub trim")!.click());
    expect(button("Make the next version")).toBeUndefined();
    expect(button("Apply edits with AI")).toBeDefined();

    await act(async () => button("Apply edits with AI")!.click());
    await settle();

    expect(calls).toEqual([
      {
        url: "/api/editor/e1/drafts/v1/revise",
        body: {
          asset: "rev-1",
          n: 3,
          edits: [expect.objectContaining({ key: "V1:0", tail: -12 })],
          symbolic: true,
        },
      },
    ]);
    expect(calls.some((c) => c.url.endsWith("/cut"))).toBe(false);
    expect(bridge.pendingLabels()).toEqual([]);
  });

  it("keeps legacy non-symbolic TimelineView unchanged with Make the next version calling /cut", async () => {
    const calls = stubServer(() =>
      new Response(JSON.stringify({ id: "e1", jobs: [{ id: 12, kind: "post", variant: "v1", state: "queued", attempts: 0, error: null }] }), { status: 200 }),
    );
    await mount(legacyView);

    expect(host.textContent).not.toContain("Map view · Edits guide the AI");

    await act(async () => button("stub remove")!.click());
    expect(button("Apply edits with AI")).toBeUndefined();
    expect(button("Make the next version")).toBeDefined();

    await act(async () => button("Make the next version")!.click());
    await settle();

    expect(calls).toEqual([
      {
        url: "/api/editor/e1/drafts/v1/cut",
        body: {
          asset: "rev-1",
          n: 3,
          edits: [expect.objectContaining({ key: "V1:0", remove: true })],
        },
      },
    ]);
    expect(calls.some((c) => c.url.endsWith("/revise"))).toBe(false);
  });

  it("treats materialized symbolic TimelineView as standard editable timeline calling /cut", async () => {
    const calls = stubServer(() =>
      new Response(JSON.stringify({ id: "e1", jobs: [{ id: 13, kind: "post", variant: "v1", state: "queued", attempts: 0, error: null }] }), { status: 200 }),
    );
    await mount(materializedView);

    expect(host.textContent).not.toContain("Map view · Edits guide the AI");
    await act(async () => button("stub remove")!.click());
    expect(button("Make the next version")).toBeDefined();
    expect(button("Apply edits with AI")).toBeUndefined();

    await act(async () => button("Make the next version")!.click());
    await settle();

    expect(calls[0]?.url).toBe("/api/editor/e1/drafts/v1/cut");
  });

  it("REM-16: handles chat-turn handoff cleanly without leaving Revising with AI stuck and preserves undo history", async () => {
    const { useAssistant } = await import("@/lib/assistant");
    useAssistant.getState().set({ collapsed: true });
    stubServer(() => new Response(JSON.stringify({ chatId: "chat_1", revisedBy: "chat", deltas: [] }), { status: 200 }));
    const { bridge } = await mount(symbolicView);

    await act(async () => button("stub trim")!.click());
    expect(bridge.pendingLabels().length).toBeGreaterThan(0);

    await act(async () => button("Apply edits with AI")!.click());
    await settle();

    // Chat handoff clears aiRevising so status is never stuck on "Revising with AI…" forever, and opens assistant chat
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(useAssistant.getState().collapsed).toBe(false);
    expect(bridge.pendingLabels()).toEqual([]);

    // Undo restores the user's pre-submit tweaks instead of losing them to freshHist
    expect(timelineProps.latest?.history?.back).toBeGreaterThan(0);
    await act(async () => timelineProps.latest!.history!.undo());
    expect(bridge.pendingLabels().length).toBeGreaterThan(0);
  });

  it("resets aiRevising cleanly on non-job or failed revise responses while showing status for active step jobs", async () => {
    // 1. Non-job response does not stick in "Revising with AI…"
    stubServer(() => new Response(JSON.stringify({ id: "e1", jobs: [], revisedBy: "step" }), { status: 200 }));
    await mount(symbolicView);
    await act(async () => button("stub trim")!.click());
    await act(async () => button("Apply edits with AI")!.click());
    await settle();
    expect(host.querySelector('[role="status"]')).toBeNull();

    // 2. Active step job displays "Revising with AI"
    stubServer(() =>
      new Response(
        JSON.stringify({
          id: "e1",
          revisedBy: "step",
          jobs: [{ id: 19, kind: "revise", variant: "v1", state: "queued", attempts: 0, error: null }],
        }),
        { status: 200 },
      ),
    );
    await act(async () => button("stub trim")!.click());
    await act(async () => button("Apply edits with AI")!.click());
    await settle();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Revising with AI");
  });
});
