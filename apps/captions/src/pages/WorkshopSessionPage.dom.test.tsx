// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkshopDocument } from "@/lib/workshop";
import { useAuth } from "@/lib/auth";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const initialDoc: WorkshopDocument = {
  id: "doc-1",
  sessionId: "s1",
  versions: [],
  kind: "carousel",
  title: "Tiny Acrobatics Warmup",
  blocks: [{ id: "b1", text: "Original slide", author: "user", at: 1 }],
  frameworkIds: [],
  createdAt: 1,
  updatedAt: 1,
};

const revertedDoc: WorkshopDocument = {
  ...initialDoc,
  blocks: [{ id: "b1", text: "Reverted v1 slide", author: "user", at: 1 }],
  updatedAt: 5,
};

const patchDocument = vi.fn();
const revertDocument = vi.fn();

const editorHarness = vi.hoisted(() => ({
  latestDoc: null as WorkshopDocument | null,
  onChange: null as ((blocks: Array<{ id?: string; text: string }>, companions: { caption: string; pinned: string }) => void) | null,
  onCarouselType: null as ((id: string) => void) | null,
  onRevert: null as ((docId: string, versionId: string) => void) | null,
}));

const cacheStore = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@/lib/local-cache", async () => {
  const React = await import("react");
  const noopRefresh = async () => {};
  return {
    useCachedLoad: <T,>(key: string | null) => {
      const [data, setData] = React.useState<T | null>(() => (key && cacheStore.has(key) ? (cacheStore.get(key) as T) : null));
      // Simulate fresh post-mount fetch so `fresh === true`
      React.useEffect(() => {
        if (!key || !cacheStore.has(key)) return;
        const val = cacheStore.get(key) as T;
        setData(Array.isArray(val) ? ([...val] as unknown as T) : val && typeof val === "object" ? ({ ...(val as object) } as T) : val);
      }, [key]);
      const set = React.useCallback(
        (next: T | ((prev: T | null) => T)) =>
          setData((prev) => (typeof next === "function" ? (next as (p: T | null) => T)(prev) : next)),
        [],
      );
      return {
        data,
        error: null,
        set,
        refresh: noopRefresh,
      };
    },
    useCachedList: () => ({ items: [], refresh: noopRefresh }),
  };
});

vi.mock("@/lib/workshop", async (real) => {
  const actual = await real<typeof import("@/lib/workshop")>();
  return {
    ...actual,
    patchDocument: (...args: unknown[]) => patchDocument(...args),
    revertDocument: (...args: unknown[]) => revertDocument(...args),
    getWorkshopAvailability: async () => actual.AVAILABILITY_LIVE,
    listFinalsForDoc: async () => [],
    keepSession: () => () => {},
  };
});

vi.mock("@/lib/workshop-summary", () => ({
  markSeen: () => {},
  patchSummary: () => {},
  refreshSummaries: async () => {},
}));

vi.mock("@/lib/instagram", async (real) => ({
  ...(await real<typeof import("@/lib/instagram")>()),
  listPosts: async () => [],
  listAccounts: async () => [],
}));
vi.mock("@/lib/designs", () => ({ listDesigns: async () => [], createDesign: async () => ({ id: "d1" }) }));
vi.mock("@/components/AppBar", () => ({ AppBar: ({ children }: { children?: React.ReactNode }) => <header>{children}</header> }));
vi.mock("@/components/workshop/WorkshopSidebar", () => ({ WorkshopSidebar: () => null }));
vi.mock("@/components/workshop/WorkshopDesk", () => ({
  DeskControls: () => null,
  WorkshopDesk: ({ islands }: { islands: { writing: { header: React.ReactNode; body: React.ReactNode }; cowork: { body: React.ReactNode } } }) => (
    <div>
      {islands.writing.header}
      {islands.writing.body}
      {islands.cowork.body}
    </div>
  ),
}));
vi.mock("@/components/workshop/DocumentTabs", () => ({
  DocumentTabs: ({ onRevert }: { onRevert: (docId: string, versionId: string) => void }) => {
    editorHarness.onRevert = onRevert;
    return null;
  },
}));
vi.mock("@/components/workshop/DocumentEditor", () => ({
  DocumentEditor: ({
    doc,
    onChange,
    onCarouselType,
  }: {
    doc: WorkshopDocument;
    onChange: (blocks: Array<{ id?: string; text: string }>, companions: { caption: string; pinned: string }) => void;
    onCarouselType?: (id: string) => void;
  }) => {
    editorHarness.latestDoc = doc;
    editorHarness.onChange = onChange;
    editorHarness.onCarouselType = onCarouselType ?? null;
    return <div data-doc-text>{doc.blocks.map((b) => b.text).join("|")}</div>;
  },
}));
vi.mock("@/components/workshop/ChatPane", () => ({ ChatPane: () => null }));
vi.mock("@/components/workshop/SessionFinals", () => ({ SessionFinals: () => null }));

const { default: WorkshopSessionPage } = await import("./WorkshopSessionPage");

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  useAuth.setState({ required: false, me: { username: "owner", role: "admin", cloud: false, off: [] } });
  patchDocument.mockReset();
  revertDocument.mockReset();
  editorHarness.latestDoc = null;
  editorHarness.onChange = null;
  editorHarness.onCarouselType = null;
  editorHarness.onRevert = null;

  cacheStore.clear();
  cacheStore.set("workshop/s/s1", { id: "s1", title: "Tiny Acrobatics", query: "", posts: [], status: "idea", createdAt: 1, updatedAt: 1 });
  cacheStore.set("workshop/s/s1/docs", [initialDoc]);
  cacheStore.set("workshop/s/s1/chat", []);

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
});

async function mountPage() {
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={["/workshop/sessions/s1"]}>
        <Routes>
          <Route path="/workshop/sessions/:sessionId" element={<WorkshopSessionPage />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await act(async () => {
    vi.advanceTimersByTime(1);
  });
}

describe("WorkshopSessionPage revertTo flush guard and per-doc epoch guard", () => {
  it("aborts revertTo when pre-revert flushBlocks fails so failed edits do not overwrite a reverted piece", async () => {
    patchDocument.mockRejectedValue(new Error("Save failed (500)"));
    revertDocument.mockResolvedValue(revertedDoc);

    await mountPage();
    expect(editorHarness.latestDoc?.blocks[0]?.text).toBe("Original slide");

    // Queue an unsaved local block edit
    await act(async () => {
      editorHarness.onChange!([{ id: "b1", text: "Unsaved edit" }], { caption: "", pinned: "" });
    });

    // Click Revert before 700ms debounce: flushBlocks runs first and fails
    await act(async () => {
      editorHarness.onRevert!("doc-1", "v1");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(patchDocument).toHaveBeenCalledTimes(1);
    expect(revertDocument).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Save failed (500)");
  });

  it("drops stale in-flight patchDocument completions and failures that settle after revertTo replaces the piece", async () => {
    let resolveRevert!: (d: WorkshopDocument) => void;
    revertDocument.mockImplementation(
      () =>
        new Promise<WorkshopDocument>((r) => {
          resolveRevert = r;
        }),
    );

    let resolveStaleSave!: (d: WorkshopDocument) => void;
    let rejectSecondStaleSave!: (e: Error) => void;
    patchDocument
      .mockImplementationOnce(
        () =>
          new Promise<WorkshopDocument>((r) => {
            resolveStaleSave = r;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<WorkshopDocument>((_r, rej) => {
            rejectSecondStaleSave = rej;
          }),
      );

    await mountPage();

    // 1) Start revertTo while no edits are pending -> revertDocument is in-flight
    await act(async () => {
      editorHarness.onRevert!("doc-1", "v1");
      await Promise.resolve();
    });
    expect(revertDocument).toHaveBeenCalledTimes(1);

    // 2) While revertDocument is in-flight, an edit debounces and dispatches patchDocument S1
    await act(async () => {
      editorHarness.onChange!([{ id: "b1", text: "Stale pre-revert edit" }], { caption: "", pinned: "" });
      vi.advanceTimersByTime(700);
      await Promise.resolve();
    });
    expect(patchDocument).toHaveBeenCalledTimes(1);

    // 3) revertDocument resolves FIRST -> bumps docEpoch and installs revertedDoc
    await act(async () => {
      resolveRevert(revertedDoc);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(editorHarness.latestDoc?.blocks[0]?.text).toBe("Reverted v1 slide");

    // 4) Stale S1 resolves AFTER revert -> ignored, revertedDoc stays intact
    await act(async () => {
      resolveStaleSave({ ...initialDoc, blocks: [{ id: "b1", text: "Stale pre-revert edit", author: "user", at: 1 }], updatedAt: 4 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(editorHarness.latestDoc?.blocks[0]?.text).toBe("Reverted v1 slide");

    // 5) Same race when stale S2 REJECTS after revert -> does not re-queue or retry 5s later
    await act(async () => {
      editorHarness.onRevert!("doc-1", "v1");
      await Promise.resolve();
    });
    await act(async () => {
      editorHarness.onChange!([{ id: "b1", text: "Stale failing edit" }], { caption: "", pinned: "" });
      vi.advanceTimersByTime(700);
      await Promise.resolve();
    });
    expect(patchDocument).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveRevert(revertedDoc);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      rejectSecondStaleSave(new Error("Transient network error"));
      await Promise.resolve();
      await Promise.resolve();
    });
    // Advance past the 5000ms retry window: no stale retry fires
    await act(async () => {
      vi.advanceTimersByTime(6000);
      await Promise.resolve();
    });
    expect(patchDocument).toHaveBeenCalledTimes(2);
    expect(editorHarness.latestDoc?.blocks[0]?.text).toBe("Reverted v1 slide");
  });

  it("preserves an in-flight block save when patchSettings updates metadata concurrently", async () => {
    let resolveBlockSave!: (d: WorkshopDocument) => void;
    patchDocument
      .mockImplementationOnce(
        () =>
          new Promise<WorkshopDocument>((r) => {
            resolveBlockSave = r;
          }),
      )
      .mockResolvedValueOnce({ ...initialDoc, carouselType: "list", updatedAt: 2 });

    await mountPage();

    // Start block save S1 (held.current is active)
    await act(async () => {
      editorHarness.onChange!([{ id: "b1", text: "Freshly typed slide" }], { caption: "", pinned: "" });
      vi.advanceTimersByTime(700);
      await Promise.resolve();
    });
    expect(patchDocument).toHaveBeenCalledTimes(1);

    // Concurrent patchSettings resolves while S1 is still in-flight
    await act(async () => {
      editorHarness.onCarouselType!("list");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(patchDocument).toHaveBeenCalledTimes(2);

    // S1 resolves -> lands cleanly in docs and releases held
    await act(async () => {
      resolveBlockSave({ ...initialDoc, carouselType: "list", blocks: [{ id: "b1", text: "Freshly typed slide", author: "user", at: 1 }], updatedAt: 3 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(editorHarness.latestDoc?.blocks[0]?.text).toBe("Freshly typed slide");
  });
});
