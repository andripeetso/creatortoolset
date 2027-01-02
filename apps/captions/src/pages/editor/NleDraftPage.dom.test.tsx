// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Draft, Edit, Timeline } from "@contracts/editor";
import type { NleAsk } from "@/lib/editor";
import { ShareThemeProvider } from "@/components/ShareTheme";
import { persistOwnColour } from "@/lib/settings";
import { storedThemeChoice } from "@/lib/share-theme";
import { fromNle } from "@/lib/nle/draft";
import type { NleTimeline } from "@/lib/nle/model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// a Tiny Acrobatics draft: one 3 s shot with its voice, and a field the AI wrote on it
const timeline: Timeline = {
  name: "Rolls v1", fps: 25, width: 1080, height: 1920,
  sources: { ver_a: { versionId: "ver_a", name: "Roll", fps: 25, tc: 0, dur: 500, w: 1080, h: 1920 } },
  tracks: {
    V1: { name: "Speaker", items: [{ src: "ver_a", in: 0, len: 75, rec: 0, link: "l", line: "Roll forward" } as never] },
    V2: { name: "B-roll", items: [] },
    A1: { name: "Voice", items: [{ src: "ver_a", in: 0, len: 75, rec: 0, link: "l" }] },
    A2: { name: "Music", items: [] },
    A3: { name: "Sound effects", items: [] },
  },
  markers: [],
};
const fake = vi.hoisted(() => ({
  queue: [] as unknown[],
  replies: [] as Array<{ id: string; result?: unknown; error?: string }>,
  topics: new Map<string, (latest?: number) => void>(),
  saved: [] as Array<[string, string, NleTimeline]>,
  draft: null as unknown as Draft,
  projectId: undefined as string | undefined,
  proxyCalls: [] as Array<[string, string[] | undefined, { check?: boolean; retry?: boolean } | undefined]>,
  proxyHandler: null as ((editId: string, versions?: string[], opts?: { check?: boolean; retry?: boolean }) => Promise<{ pending: string[]; light?: string[]; failed?: string[]; proxied?: string[]; playable?: string[] }>) | null,
  pending: [] as string[],
  light: [] as string[],
  failed: [] as string[],
  onLibraryChange: null as (() => void) | null,
  libraryCalls: [] as Array<string | undefined>,
  libraries: [] as Array<{ id: string; name: string; settings?: Record<string, unknown> }>,
  assets: [] as Array<{ id: string; libraryId: string; kind: string; title: string; versionId: string; state: string }>,
  editGate: null as (() => Promise<void>) | null,
  jobs: [] as Array<{ id: number; kind: string; variant: string; state: string }>,
}));
const SOUND = ["gain_db", "fade_in", "fade_out", "enabled", "mute"];
const renders = { edj_version: 1, tracks: { V1: ["zoom", "tilt", "fade_in", "fade_out", "enabled"], V2: ["zoom", "tilt", "enabled", "hidden"], A1: SOUND, A2: SOUND, A3: SOUND } };
vi.mock("@/lib/editor", async (orig) => ({
  ...(await orig<typeof import("@/lib/editor")>()),
  getEdit: async (id: string) => {
    if (fake.editGate) await fake.editGate();
    return { id, name: "Rolls", ...(fake.projectId ? { projectId: fake.projectId } : {}), jobs: fake.jobs, plans: [], lines: [], drafts: [], previews: {}, marks: {} } as unknown as Edit;
  },
  getDraft: async () => fake.draft,
  editInsight: async () => ({ revision: 2, sources: 1, durationSeconds: 5, feedbackCount: 0,
    preferences: "", review: { assetId: "render", n: 1 } }),
  saveTimeline: async (id: string, name: string, tl: NleTimeline) => (fake.saved.push([id, name, tl]), { id: "e1", name: "Rolls", jobs: [], plans: [], lines: [], drafts: [], previews: {}, marks: {} }),
  ensureEditProxies: async (editId: string, versions?: string[], opts?: { check?: boolean; retry?: boolean }) => {
    fake.proxyCalls.push([editId, versions, opts]);
    if (fake.proxyHandler) return fake.proxyHandler(editId, versions, opts);
    const list = versions ? fake.pending.filter((v) => versions.includes(v)) : [...fake.pending];
    return { queued: opts?.check ? [] : list, pending: list, light: fake.light, failed: fake.failed };
  },
  clipSource: async (_editId: string, clip: string) => ({
    source: { versionId: clip, name: "Extra 4K", fps: 25, tc: 0, dur: 100, w: 1920, h: 1080 },
    sound: true,
  }),
  nlePending: async () => ({ requests: fake.queue.splice(0) }),
  nleReply: async (r: { id: string }) => void fake.replies.push(r),
  listLuts: async () => [],
}));
vi.mock("@/lib/sync", async (orig) => ({
  ...(await orig<typeof import("@/lib/sync")>()),
  clientId: "tab-1",
  onTopic: (topic: string, fn: () => void) => (fake.topics.set(topic, fn), () => fake.topics.delete(topic)),
}));
vi.mock("@/lib/auth", async (orig) => ({ ...(await orig<typeof import("@/lib/auth")>()), useMe: () => ({ username: "tiny" }), canChange: () => true }));
vi.mock("@/lib/library", () => ({
  listLibraries: async (workspace?: string) => (fake.libraryCalls.push(workspace), fake.libraries),
  listAssets: async () => ({ items: fake.assets }),
  getWatch: async () => ({ allowed: false, folders: [] }),
  getAsset: async (_lib: string, id: string) => fake.assets.find((a) => a.id === id) ?? null,
  useLibraryChanges: (cb: () => void) => {
    fake.onLibraryChange = cb;
  },
}));
const importedListeners = new Set<(libraryId: string, folderId?: string) => void>();
vi.mock("@/lib/import-queue", async (orig) => {
  const actual = await orig<typeof import("@/lib/import-queue")>();
  return {
    ...actual,
    onImported: (fn: (libraryId: string, folderId?: string) => void) => {
      importedListeners.add(fn);
      const off = actual.onImported(fn);
      return () => {
        importedListeners.delete(fn);
        off();
      };
    },
  };
});
vi.mock("@/components/AppBar", () => ({ AppBar: ({ trail, children }: { trail: string; children: unknown }) => <header>{trail}{children as never}</header> }));
const { NleDraftPage } = await import("./NleDraftPage");
const { readyVersion } = await import("./DraftFiles");
const { useImportQueue } = await import("@/lib/import-queue");

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const deliver = async (a: Partial<NleAsk> & { id: string }) => {
  fake.queue.push({ edit: "e1", draft: "v1", kind: "run", ...a });
  act(() => fake.topics.get("nle:tab-1")!());
  await flush();
};

beforeEach(() => {
  fake.queue.length = 0;
  fake.replies.length = 0;
  fake.saved.length = 0;
  fake.proxyCalls.length = 0;
  fake.proxyHandler = null;
  fake.projectId = undefined;
  fake.pending = [];
  fake.light = [];
  fake.failed = [];
  fake.onLibraryChange = null;
  fake.libraryCalls.length = 0;
  fake.libraries = [];
  fake.assets = [];
  fake.editGate = null;
  fake.jobs = [];
  fake.draft = { timeline, notes: [], qa: { ok: true, notes: [], shared: [] }, filed: null, renders };
  delete document.documentElement.dataset.macPlaces;
  delete document.documentElement.dataset.macNativeEditor;
  delete (window as unknown as { webkit?: object }).webkit;
  window.history.pushState({}, "", "/editor/e1/v1");
  // the clips' files and thumbnails: none here
  vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
});

describe("the public timeline page on the editor", () => {
  it("opens the draft, runs the chat's commands there, refuses a version-2 edit, and Save sends the whole timeline with what it didn't know", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
    await flush();
    await flush();
    expect(host.querySelector('[data-clip][aria-label^="V1"]')).toBeTruthy();
    await deliver({ id: "r1", commands: [{ id: "setLength", params: { seconds: 5 } }] });
    expect(fake.replies.at(-1)).toEqual({ id: "r1", result: expect.objectContaining({ length: 5 }) });
    await deliver({ id: "r2", commands: [{ id: "selectAll", params: {} }, { id: "key", params: { prop: "zoom" } }] });
    expect(fake.replies.at(-1)?.error).toContain("Not in this server's renders yet");
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", metaKey: true, bubbles: true })));
    await flush();
    expect(fake.saved).toHaveLength(1);
    const [id, name, tl] = fake.saved[0]!;
    expect([id, name]).toEqual(["e1", "v1"]);
    const back = fromNle(tl);
    expect(back.tracks.V1.items[0]).toMatchObject({ len: 125, line: "Roll forward", link: "l" });
    expect(back.tracks.A1.items[0]).toMatchObject({ len: 125 });
    act(() => root.unmount());
  });

  it("keeps the editor open through save and selects the new shot at an exact cut on the finished render", async () => {
    const { useAssistant } = await import("@/lib/assistant");
    const { useAuth } = await import("@/lib/auth");
    const prevMe = useAuth.getState().me;
    useAuth.setState({ me: { username: "edit-details" } as never });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
      await flush();
      await deliver({ id: "extend", commands: [{ id: "setLength", params: { seconds: 5 } }] });
      await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", metaKey: true, bubbles: true })));
      await flush();
      const saved = fromNle(fake.saved[0]![2]);
      fake.draft = { ...fake.draft, rev: 2, timeline: saved, filed: { assetId: "render", n: 1 },
        view: { tracks: [{ items: [
          { rec: 0, len: 29, track: "V2", key: "V2:0", label: "First" },
          { rec: 29, len: 96, track: "V2", key: "V2:29", label: "Second" },
        ] }] } } as unknown as Draft;
      fake.jobs = [{ id: 2, kind: "render", variant: "v1", state: "done" }];
      act(() => fake.topics.get("editor")!(999));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
      const click = (label: string) => act(async () => {
        const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent === label || b.getAttribute("aria-label") === label);
        expect(button, label).toBeTruthy();
        button!.click();
      });
      await click("Edit details");
      const dialog = document.querySelector('[role="dialog"]')!;
      const video = dialog.querySelector("video")!;
      expect(video, dialog.textContent ?? "").toBeTruthy();
      Object.defineProperty(video, "currentTime", { value: 1.16 });
      await click("Mark a point");
      const picker = dialog.querySelector<HTMLButtonElement>('[aria-label="Select point in frame"]')!;
      picker.getBoundingClientRect = () => new DOMRect(10, 20, 400, 200);
      await act(async () => { picker.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1, clientX: 110, clientY: 170 })); });
      const select = dialog.querySelector("select")!;
      expect(select.textContent).not.toContain("First");
      await act(async () => { select.value = "V2:29"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      await click("Ask about this");
      const note = useAssistant.getState().quote!;
      expect(JSON.parse(note.slice(note.indexOf("{")))).toMatchObject({ revision: 2, frame: 29, layer: "V2:29", point: { x: .25, y: .75 } });
    } finally {
      useAssistant.getState().setQuote(null);
      act(() => root.unmount());
      useAuth.setState({ me: prevMe });
      host.remove();
    }
  });

  it("a planned edit opens on its render (Rendered), so its texts and effects show; an unsaved edit goes back to the timeline", async () => {
    fake.draft = { ...fake.draft, timeline: { ...timeline, plan: { kind: "talking head", texts: [{ text: "Tiny", from: 0, to: 2 } as never] } }, filed: { assetId: "rev-1", n: 3 } };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
    await flush();
    await flush();
    const rendered = () => host.querySelector<HTMLVideoElement>('video[aria-label="Rendered"]');
    const button = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Viewer shows"] button')].find((b) => b.textContent === "rendered")!;
    expect(rendered()?.getAttribute("src")).toBe("/api/review/assets/rev-1/v/3/play");
    expect(button().getAttribute("aria-pressed")).toBe("true");
    await deliver({ id: "r3", commands: [{ id: "setLength", params: { seconds: 5 } }] });
    expect(rendered()).toBeNull();
    expect(button().disabled).toBe(true);
    act(() => root.unmount());
  });

  it("ensures proxies on draft load, shows Making proxy and Rendered fallback, and reloads /play?r=1 when library changes", async () => {
    fake.pending = ["ver_a"];
    fake.draft = { ...fake.draft, filed: { assetId: "rev-2", n: 1 } };
    const ctx = new Proxy({} as Record<string | symbol, unknown>, {
      get: (t, k) => (k in t ? t[k] : () => {}),
      set: (t, k, v) => ((t[k] = v), true),
    });
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const sources: string[] = [];
    const origSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")!;
    const spy = vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement, v: string) {
      sources.push(v);
      origSrc.set?.call(this, v);
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
    await flush();
    await flush();
    expect(fake.proxyCalls[0]).toEqual(["e1", ["ver_a"], undefined]);
    expect(host.textContent).toContain("Making proxy…");
    // falls back to Rendered while a proxy is pending on an unplanned filed draft
    expect(host.querySelector<HTMLVideoElement>('video[aria-label="Rendered"]')?.getAttribute("src")).toBe("/api/review/assets/rev-2/v/1/play");
    // proxy completes -> library change triggers check-only re-check and bumps ?r=1
    fake.pending = [];
    act(() => fake.onLibraryChange?.());
    await flush();
    await flush();
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(fake.proxyCalls[1]).toEqual(["e1", ["ver_a"], { check: true }]);
    expect(host.textContent).not.toContain("Making proxy…");
    expect(sources.some((s) => s.includes("/api/library/media/ver_a/play?r=1"))).toBe(true);
    spy.mockRestore();
    ctxSpy.mockRestore();
    act(() => root.unmount());
  });

  it("a clip that plays while its proxy is made keeps the Viewer on the timeline; a proxy that could not be made says so, with Retry", async () => {
    fake.pending = fake.light = ["ver_a"];
    fake.draft = { ...fake.draft, filed: { assetId: "rev-2", n: 1 } };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
    await flush();
    await flush();
    expect(host.textContent).toContain("Making proxy…");
    expect(host.querySelector('video[aria-label="Rendered"]')).toBeNull();
    fake.pending = fake.light = [];
    fake.failed = ["ver_a"];
    act(() => fake.onLibraryChange?.());
    await flush();
    expect(host.textContent).toContain("Could not make proxy");
    const retry = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Retry")!;
    await act(async () => retry.click());
    expect(fake.proxyCalls.at(-1)).toEqual(["e1", ["ver_a"], { retry: true }]);
    act(() => root.unmount());
  });

  it("ignores out-of-order ensureProxies responses so stale replies never clobber newer state", async () => {
    let call = 0;
    let resolveStale!: (r: { pending: string[]; failed?: string[]; proxied?: string[] }) => void;
    fake.proxyHandler = async () => {
      call++;
      if (call === 1) return { pending: ["ver_a"] };
      if (call === 2) return new Promise((r) => { resolveStale = r; });
      return { pending: [], proxied: ["ver_a"] };
    };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
    await flush();
    expect(host.textContent).toContain("Making proxy…");
    // fire stale check (call #2, held) then newer check (call #3, resolves proxied)
    act(() => fake.onLibraryChange?.());
    act(() => fake.onLibraryChange?.());
    await flush();
    expect(host.textContent).not.toContain("Making proxy…");
    // late stale reply arrives with failed/pending -> must be ignored
    await act(async () => resolveStale({ pending: [], failed: ["ver_a"] }));
    await flush();
    expect(host.textContent).not.toContain("Could not make proxy");
    expect(host.textContent).not.toContain("Making proxy…");
    act(() => root.unmount());
  });

  it("dragging a clip out of the bin does not queue a proxy until it actually lands on the timeline", async () => {
    fake.libraries = [{ id: "lib_1", name: "Studio" }];
    fake.assets = [{ id: "a2", libraryId: "lib_1", kind: "video", title: "Extra 4K", versionId: "ver_b", state: "ready" }];
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
    await flush();
    expect(fake.proxyCalls).toEqual([["e1", ["ver_a"], undefined]]);

    const libBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Library")!;
    expect(libBtn).toBeTruthy();
    await act(async () => libBtn.click());
    await flush();
    await act(() => new Promise((done) => setTimeout(done, 250)));
    await flush();

    const clipBtn = host.querySelector<HTMLButtonElement>('[title="Extra 4K"]')!;
    expect(clipBtn).toBeTruthy();
    // dragging starts readDrop preview without inserting -> must NOT queue a proxy
    const bag = new Map<string, string>();
    const dt = {
      setData: (k: string, v: string) => { bag.set(k, v); },
      getData: (k: string) => bag.get(k) ?? "",
      types: ["application/x-ct-bin-clip"],
      effectAllowed: "copy",
    };
    await act(async () => {
      const ev = new Event("dragstart", { bubbles: true });
      Object.defineProperty(ev, "dataTransfer", { value: dt });
      clipBtn.dispatchEvent(ev);
    });
    await flush();
    expect(fake.proxyCalls).toEqual([["e1", ["ver_a"], undefined]]);

    // clicking inserts the clip onto the timeline -> queues proxy for the new source
    await act(async () => clipBtn.click());
    await flush();
    expect(fake.proxyCalls).toEqual([
      ["e1", ["ver_a"], undefined],
      ["e1", ["ver_b"], undefined],
    ]);
    act(() => root.unmount());
  });

  it("opens an empty timeline on the Library bin even when getEdit resolves after getDraft", async () => {
    let releaseEdit!: () => void;
    fake.editGate = () => new Promise<void>((r) => { releaseEdit = r; });
    fake.libraries = [{ id: "lib_1", name: "Studio", settings: {} }];
    fake.assets = [{ id: "a2", libraryId: "lib_1", kind: "video", title: "Extra 4K", versionId: "ver_b", state: "ready" }];
    fake.draft = {
      ...fake.draft,
      timeline: {
        ...timeline,
        sources: {},
        tracks: { V1: { name: "Speaker", items: [] }, V2: { name: "B-roll", items: [] }, A1: { name: "Voice", items: [] }, A2: { name: "Music", items: [] }, A3: { name: "Sound effects", items: [] } },
      },
    };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e-empty/v1"]}><NleDraftPage id="e-empty" name="v1" /></MemoryRouter>));
    await flush();
    // draft resolved first while edit is still pending -> NleEditor mounted without bin
    expect(host.querySelector('[data-lane="V1"]')).toBeTruthy();
    expect(host.querySelector('button[aria-label="Add files"]')).toBeNull();
    // edit resolves -> Library bin arrives and opens automatically with clips and Add files
    await act(async () => releaseEdit());
    await flush();
    await act(() => new Promise((done) => setTimeout(done, 250)));
    await flush();
    const libBtn = [...host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Bins"] button')].find((b) => b.textContent?.trim() === "Library")!;
    expect(libBtn?.getAttribute("aria-current")).toBe("true");
    expect(host.querySelector('button[aria-label="Add files"]')).toBeTruthy();
    expect(host.querySelector('[title="Extra 4K"]')).toBeTruthy();
    // a same-tab import refreshes the Library bin via onImported (useLibraryChanges skips this tab's own writes)
    fake.assets = [...fake.assets, { id: "a3", libraryId: "lib_1", kind: "video", title: "Fresh Drop", versionId: "ver_c", state: "ready" }];
    act(() => { for (const fn of importedListeners) fn("lib_1"); });
    await act(() => new Promise((done) => setTimeout(done, 250)));
    await flush();
    expect(host.querySelector('[title="Fresh Drop"]')).toBeTruthy();
    act(() => root.unmount());
  });

  it("readyVersion keeps tracking an uploaded file even when an overlapping drop prunes it from the import queue", async () => {
    vi.useFakeTimers();
    try {
      const f = new File(["x"], "drop2.mp4", { type: "video/mp4" });
      useImportQueue.setState({
        items: [{ key: 7, libraryId: "lib_1", mac: true, file: f, sent: 0, status: "uploading", inPlace: true }],
      });
      const pending = readyVersion("lib_1", 7, () => true);
      // upload finishes and sets assetId, then a second drop immediately prunes finished items before the next 1 s tick
      useImportQueue.setState({
        items: [{ key: 7, libraryId: "lib_1", mac: true, file: f, sent: 1, status: "added", inPlace: true, assetId: "a_drop" }],
      });
      useImportQueue.setState({ items: [] });
      fake.assets = [{ id: "a_drop", libraryId: "lib_1", kind: "video", title: "Drop 2", versionId: "ver_drop", state: "ready" }];
      await vi.advanceTimersByTimeAsync(1100);
      expect(await pending).toBe("ver_drop");
    } finally {
      useImportQueue.setState({ items: [] });
      vi.useRealTimers();
    }
  });

  it("drops local video and still image directly onto the editor with zero modal, skips proxy requests, shows Process & ingest, and intercepts .otio export", async () => {
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((() => {
      let n = 0;
      return () => `blob:instant-${++n}`;
    })());
    const revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    // Stub HTMLVideoElement and Image probing so probeLocalFile resolves immediately in happy-dom
    const origCreate = document.createElement.bind(document);
    const createElSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
      const el = origCreate(tag, opts);
      if (tag === "video") {
        Object.defineProperty(el, "duration", { value: 6, configurable: true });
        Object.defineProperty(el, "videoWidth", { value: 1920, configurable: true });
        Object.defineProperty(el, "videoHeight", { value: 1080, configurable: true });
        Object.defineProperty(el, "src", {
          set() {
            queueMicrotask(() => (el as HTMLVideoElement).onloadedmetadata?.(new Event("loadedmetadata")));
          },
          get() { return ""; },
          configurable: true,
        });
      }
      return el;
    }) as typeof document.createElement);
    const OrigImage = globalThis.Image;
    class FakeImage {
      naturalWidth = 1080;
      naturalHeight = 1920;
      onload: ((e: Event) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.(new Event("load")));
      }
    }
    vi.stubGlobal("Image", FakeImage);

    fake.libraries = [{ id: "lib_1", name: "Studio", settings: {} }];
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e-instant/v1"]}><NleDraftPage id="e-instant" name="v1" /></MemoryRouter>));
      await flush();
      await flush();
      expect(fake.proxyCalls).toEqual([["e-instant", ["ver_a"], undefined]]);

      // Drop a video + still image directly onto V1 lane
      const v1 = host.querySelector('[data-lane="V1"]')!;
      const fVid = new File(["vid"], "raw-take.mp4", { type: "video/mp4", lastModified: 100 });
      const fImg = new File(["img"], "card.png", { type: "image/png", lastModified: 200 });
      const dt = { types: ["Files"], files: [fVid, fImg], items: [] };
      await act(async () => {
        const ev = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "dataTransfer", { value: dt });
        Object.defineProperty(ev, "clientX", { value: 400 });
        v1.dispatchEvent(ev);
      });
      await flush();
      await flush();

      // Zero blocking Add modal opened; both clips landed immediately on V1 (original + raw-take + card = 3 V1 clips),
      // while A1 got only the video's voice (original + raw-take = 2 A1 clips, NO phantom voice for card.png!)
      expect(document.body.textContent).not.toContain("Add 2 files");
      expect(host.querySelectorAll('[data-clip][aria-label^="V1"]')).toHaveLength(3);
      expect(host.querySelectorAll('[data-clip][aria-label^="A1"]')).toHaveLength(2);

      // Local clips must NOT trigger server proxy requests
      expect(fake.proxyCalls).toEqual([["e-instant", ["ver_a"], undefined]]);

      // AppBar shows Process & ingest (2)
      const ingestBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Process & ingest (2)"));
      expect(ingestBtn).toBeTruthy();

      // Download timeline (.otio), in the bar's More menu, intercepts the download and opens the guided funnel in export mode
      await act(async () => void host.querySelector('button[aria-label="More"]')!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })));
      const menuEl = document.querySelector<HTMLElement>('[role="menu"]')!;
      expect(menuEl.firstElementChild?.getAttribute("role")).not.toBe("separator");
      expect(menuEl.textContent).toContain("Export timeline");
      const otioItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((a) => a.textContent?.includes(".otio"))!;
      expect(otioItem).toBeTruthy();
      const menu = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((a) => a.textContent).join("|");
      expect(menu).toMatch(/\.fcpxml.*\.otio.*\.xml/);
      expect(menu).not.toMatch(/Send back/);
      await act(async () => otioItem.click());
      await flush();
      expect(document.body.textContent).toContain("Process & ingest to Media Library");
      expect(document.body.textContent).toContain("Exporting the timeline needs every clip on this timeline");
      expect(document.body.textContent).toContain("raw-take");
      expect(document.body.textContent).toContain("card");
    } finally {
      act(() => root.unmount());
      vi.stubGlobal("Image", OrigImage);
      createElSpy.mockRestore();
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });

  it("keeps the cached clip open and picks up a later server backup if the drive disconnects", async () => {
    fake.projectId = "ws_mac";
    fake.libraries = [{ id: "lib_mac", name: "Studio" }];
    let answer!: () => void;
    const wait = new Promise<void>((resolve) => { answer = resolve; });
    fake.proxyHandler = async () => {
      await wait;
      return { pending: [], playable: ["ver_a"] };
    };
    document.documentElement.dataset.macPlaces = "1";
    const url = "ctlocal://media/cached";
    const postMessage = async () => ({ versions: { ver_a: { state: "cached", url } } });
    (window as unknown as { webkit: object }).webkit = { messageHandlers: { thisMac: { postMessage } } };
    const ctx = new Proxy({}, { get: () => () => {} });
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as CanvasRenderingContext2D);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e-mac/v1"]}><NleDraftPage id="e-mac" name="v1" /></MemoryRouter>));
      await flush();
      const video = () => host.querySelector<HTMLVideoElement>(`video[src="${url}"]`);
      await vi.waitFor(() => expect(video()).toBeTruthy());
      const el = video()!;
      await act(async () => answer());
      await act(() => new Promise((done) => setTimeout(done, 60)));
      expect(video()).toBe(el);
      act(() => void el.dispatchEvent(new Event("error")));
      expect(el.getAttribute("src")).toBe("/api/library/media/ver_a/play");
    } finally {
      act(() => root.unmount());
      host.remove();
      spy.mockRestore();
    }
  });

  it("refreshes Mac places BEFORE clearing proxy preparing state so cached ctlocal:// proxy plays with zero Media Offline flash, and renders library thumb images in Media Pool", async () => {
    fake.projectId = "ws_mac";
    fake.libraries = [{ id: "lib_mac", name: "Studio" }];
    fake.pending = ["ver_a"];
    document.documentElement.dataset.macPlaces = "1";
    let cachedReady = false;
    let checkCalls = 0;
    const post = vi.fn(async () => {
      checkCalls++;
      return {
        versions: {
          ver_a: cachedReady
            ? { state: "here", path: "/f/ver_a.mp4", url: "ctlocal://media/orig", cached: "ctlocal://media/proxy_ver_a" }
            : { state: "here", path: "/f/ver_a.mp4", url: "ctlocal://media/orig" },
        },
      };
    });
    (window as unknown as { webkit: object }).webkit = { messageHandlers: { thisMac: { postMessage: post } } };
    const ctx = new Proxy({} as Record<string | symbol, unknown>, {
      get: (t, k) => (k in t ? t[k] : () => {}),
      set: (t, k, v) => ((t[k] = v), true),
    });
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const sources: string[] = [];
    const origSrc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")!;
    const spy = vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement, v: string) {
      sources.push(v);
      origSrc.set?.call(this, v);
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e-mac/v1"]}><NleDraftPage id="e-mac" name="v1" /></MemoryRouter>));
      await flush();
      await flush();
      expect(host.textContent).toContain("Making proxy…");
      // Media Pool card renders the instant library thumbnail JPEG instead of waiting on video decode
      expect(host.querySelector('img[src="/api/library/media/ver_a/thumb"]')).toBeTruthy();

      // Local Mac proxy finishes: ProxyCache now has proxy_ver_a and server reports pending=[]
      cachedReady = true;
      fake.pending = [];
      const callsBefore = checkCalls;
      act(() => fake.onLibraryChange?.());
      await flush();
      await flush();
      await act(() => new Promise((done) => setTimeout(done, 30)));

      expect(checkCalls).toBeGreaterThan(callsBefore);
      expect(host.textContent).not.toContain("Making proxy…");
      expect(sources.some((s) => s === "ctlocal://media/proxy_ver_a")).toBe(true);
      // Must NEVER have fallen back to the unplayable original ctlocal://media/orig
      expect(sources.some((s) => s === "ctlocal://media/orig")).toBe(false);
    } finally {
      spy.mockRestore();
      ctxSpy.mockRestore();
      act(() => root.unmount());
    }
  });
});

describe("in a Mac app that draws the editor in its window", () => {
  const SLOT = { x: 0, y: 96, width: 1200, height: 700 };
  const BUBBLE = { x: 1100, y: 700, width: 56, height: 56 };
  /** The Mac app's side of the bridge: what the page told it, in order. */
  const macEditor = (status: object, open: object = { ok: true }) => {
    const sent: string[] = [];
    document.documentElement.dataset.macNativeEditor = "1";
    const postMessage = async (m: string) => {
      sent.push(m);
      return m === "native-editor:status" ? status : m.startsWith("native-editor:open:") ? open : { ok: true };
    };
    (window as unknown as { webkit: object }).webkit = { messageHandlers: { thisMac: { postMessage } } };
    vi.stubGlobal("fetch", async (url: string) => (String(url).endsWith("/native-bundle") ? Response.json({ draft: fake.draft }) : new Response(null, { status: 404 })));
    return sent;
  };
  /** happy-dom lays nothing out: the slot and the assistant's bubble get a place, the rest none. */
  const layout = () => vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const r = this.hasAttribute("data-editor-slot") ? SLOT : this.hasAttribute("data-assistant-dock") ? BUBBLE : { x: 0, y: 0, width: 0, height: 0 };
    return { ...r, left: r.x, top: r.y, right: r.x + r.width, bottom: r.y + r.height } as DOMRect;
  });
  const frame = () => act(() => new Promise<void>((done) => setTimeout(done, 40)));
  const viewports = (sent: string[]) => sent.filter((m) => m.startsWith("native-editor:viewport:")).map((m) => JSON.parse(m.slice("native-editor:viewport:".length)));
  const open = async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><ShareThemeProvider><NleDraftPage id="e1" name="v1" /></ShareThemeProvider></MemoryRouter>));
    await flush();
    await flush();
    await frame();
    return { host, root };
  };

  it("leaves a slot that paints nothing and keeps the Mac app in step with it", async () => {
    const sent = macEditor({ available: true, embedded: true });
    const rects = layout();
    const { host, root } = await open();
    try {
      // the bars and the slot: no web editor, no card about another window
      expect(host.querySelector('[data-editor-slot="open"]')?.childElementCount).toBe(0);
      expect(host.querySelector('[data-editor-slot="open"]')?.closest(".dark")).toBeNull();
      const appearance = sent.find((m) => m.startsWith("native-editor:appearance:"))!;
      expect(JSON.parse(appearance.slice("native-editor:appearance:".length))).toEqual({
        editId: "e1", draftName: "v1", system: true, accent: [expect.any(Number), expect.any(Number), expect.any(Number)],
      });
      expect(host.querySelector("[data-lane]")).toBeNull();
      expect(host.textContent).not.toMatch(/Native|Web Editor/);
      // one bar over the editor, with Save: the rest is in its More menu
      expect(host.querySelector('[data-editor-slot="open"]')?.previousElementSibling).toBeNull();
      expect(host.querySelector("header")?.textContent).toMatch(/Save/);
      expect(host.querySelector("header")?.textContent).not.toMatch(/Approve/);
      expect(host.querySelector("header")?.textContent).not.toMatch(/Send back|otio|Review/);
      const shown = { visible: true, ...SLOT, interactive: true, holes: [] };
      const opened = JSON.parse(sent.find((m) => m.startsWith("native-editor:open:"))!.slice("native-editor:open:".length));
      expect(opened).toMatchObject({ editId: "e1", draftName: "v1", rect: shown });
      expect(viewports(sent)).toEqual([shown]);

      // the assistant's bubble floats over the slot: a hole; a toast that is not shown is none
      const bubble = document.body.appendChild(document.createElement("button"));
      bubble.setAttribute("data-assistant-dock", "");
      await frame();
      expect(viewports(sent).at(-1)).toEqual({ ...shown, holes: [BUBBLE] });
      // an open menu takes the pointer for the page; closed, the editor has it again
      const menu = document.body.appendChild(document.createElement("div"));
      menu.setAttribute("role", "menu");
      menu.setAttribute("data-state", "open");
      await frame();
      expect(viewports(sent).at(-1)).toMatchObject({ visible: true, interactive: false });
      menu.setAttribute("data-state", "closed");
      await frame();
      expect(viewports(sent).at(-1)).toMatchObject({ interactive: true });
      // Settings over the page: the router inside still says the page behind
      window.history.pushState({}, "", "/settings/general");
      menu.remove();
      await frame();
      expect(viewports(sent).at(-1)).toMatchObject({ interactive: false });
      window.history.pushState({}, "", "/editor/e1/v1");
      bubble.remove();
      await frame();
      expect(viewports(sent).at(-1)).toEqual(shown);
      // nothing changed: nothing sent
      const n = sent.length;
      document.body.appendChild(document.createElement("i")).remove();
      await frame();
      expect(sent).toHaveLength(n);

      // the bar's Save: the unsaved mark, a refused save beside it, and the save itself
      const tell = (detail: object) => act(() => void window.dispatchEvent(new CustomEvent("mac-native-editor", { detail: { editId: "e1", draftName: "v1", ...detail } })));
      tell({ type: "dirty", dirty: true });
      expect(host.querySelector('[aria-label="Unsaved changes"]')).toBeTruthy();
      tell({ type: "save_error", error: "Not in this server's renders yet: V2" });
      expect(host.querySelector("header")?.textContent).toContain("Not in this server's renders yet: V2");
      const save = [...host.querySelectorAll<HTMLButtonElement>("header button")].find((b) => b.textContent?.trim() === "Save")!;
      await act(async () => save.click());
      expect(sent).toContain("native-editor:save");
      // the Local Ingest funnel is a dialog over the slot
      tell({ type: "ingest_local" });
      await flush();
      await frame();
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
      expect(viewports(sent).at(-1)).toMatchObject({ interactive: false });
    } finally {
      act(() => root.unmount());
      rects.mockRestore();
    }
    // leaving hides it; the editor keeps its unsaved edits, so it is not closed
    expect(viewports(sent).at(-1)).toMatchObject({ visible: false });
    expect(sent).not.toContain("native-editor:close");
  });

  it("syncs Appearance with the active draft without reopening the timeline", async () => {
    const sent = macEditor({ available: true, embedded: true });
    const rects = layout();
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    const { root } = await open();
    const choose = (choice: string, draftName = "v1") => act(() => {
      window.dispatchEvent(new CustomEvent("mac-native-editor", { detail: { type: "theme", editId: "e1", draftName, choice } }));
    });
    const look = () => JSON.parse(sent.filter((m) => m.startsWith("native-editor:appearance:")).at(-1)!.slice("native-editor:appearance:".length));
    try {
      choose("dark", "v2");
      expect(storedThemeChoice(false)).toBe("system");
      choose("light");
      expect(storedThemeChoice(false)).toBe("light");
      expect(look().system).toBe(false);
      choose("invalid");
      expect(storedThemeChoice(false)).toBe("light");
      act(() => persistOwnColour("emerald"));
      expect(look().accent).toEqual([5, 150, 105]);
      choose("system");
      expect(look().system).toBe(true);
      expect(sent.filter((m) => m.startsWith("native-editor:open:"))).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      rects.mockRestore();
      vi.unstubAllGlobals();
      document.documentElement.classList.remove("dark");
      document.documentElement.style.removeProperty("color-scheme");
    }
  });

  it("a Mac app that does not draw the editor in its window gets the web editor", async () => {
    const sent = macEditor({ available: true });
    const { host, root } = await open();
    expect(host.querySelector('[data-lane="V1"]')).toBeTruthy();
    expect(host.querySelector("[data-editor-slot]")).toBeNull();
    expect(sent).toEqual(["native-editor:status"]);
    act(() => root.unmount());
    expect(sent).toEqual(["native-editor:status"]);
  });

  it("an editor that does not open says so, with Retry", async () => {
    const sent = macEditor({ available: true, embedded: true }, { ok: false, error: "Binary missing" });
    const rects = layout();
    const { host, root } = await open();
    try {
      const slot = host.querySelector("[data-editor-slot]")!;
      expect(slot.getAttribute("data-editor-slot")).toBe("");
      expect(slot.textContent).toBe("Could not open the editorRetry");
      expect(viewports(sent).at(-1)).toMatchObject({ visible: false });
      const opens = () => sent.filter((m) => m.startsWith("native-editor:open:")).length;
      expect(opens()).toBe(1);
      await act(async () => slot.querySelector("button")!.click());
      await flush();
      await flush();
      expect(opens()).toBe(2);
    } finally {
      act(() => root.unmount());
      rects.mockRestore();
    }
  });

  it("shows the custom editor loader through opening stages and clears it once open", async () => {
    const defer = <T,>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const statusGate = defer<object>();
    const bundleGate = defer<Response>();
    const openGate = defer<object>();
    document.documentElement.dataset.macNativeEditor = "1";
    const postMessage = async (m: string) => {
      if (m === "native-editor:status") return statusGate.promise;
      if (m.startsWith("native-editor:open:")) return openGate.promise;
      return { ok: true };
    };
    (window as unknown as { webkit: object }).webkit = { messageHandlers: { thisMac: { postMessage } } };
    vi.stubGlobal("fetch", async (url: string) => (String(url).endsWith("/native-bundle") ? bundleGate.promise : new Response(null, { status: 404 })));
    const rects = layout();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
      expect(host.querySelector('[role="status"]')?.textContent).toContain("Opening editor");

      statusGate.resolve({ available: true, embedded: true });
      await flush();
      expect(host.querySelector('[role="status"]')?.textContent).toContain("Loading timeline");

      bundleGate.resolve(Response.json({ draft: fake.draft }));
      await flush();
      const preparing = host.querySelector('[role="status"]')?.textContent ?? "";
      expect(preparing).toContain("Preparing");
      expect(preparing).toContain("1080×1920");

      openGate.resolve({ ok: true });
      await flush();
      await frame();
      expect(host.querySelector('[data-editor-slot="open"]')?.childElementCount).toBe(0);
    } finally {
      act(() => root.unmount());
      rects.mockRestore();
    }
  });

  it("REM-16: hides Export timeline & Duplicate on symbolic stub and auto-reloads Native Mac editor when Pass-2 materialization completes", async () => {
    const symbolicStub: Draft = {
      ...fake.draft,
      symbolic: { generator: "closed_pipeline", materialized: false, manifestRef: "drafts/v1.manifest.json" },
    };
    const materializedDraft: Draft = {
      ...fake.draft,
      symbolic: { generator: "closed_pipeline", materialized: true, manifestRef: "drafts/v1.manifest.json" },
    };
    fake.draft = symbolicStub;

    // 1. Web mode symbolic stub: AppBar More menu hides Export timeline & Duplicate
    const webHost = document.body.appendChild(document.createElement("div"));
    const webRoot = createRoot(webHost);
    try {
      await act(async () => webRoot.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
      await flush();
      await flush();
      const moreBtn = webHost.querySelector<HTMLButtonElement>('button[aria-label="More"]');
      expect(moreBtn).toBeTruthy();
      await act(async () => moreBtn!.click());
      await flush();
      expect(document.body.textContent).not.toContain("Export timeline");
      expect(document.body.textContent).not.toContain("Duplicate");
    } finally {
      act(() => webRoot.unmount());
      webHost.remove();
    }

    // 2. Native Mac mode: opens with symbolic stub (does NOT call native-editor:open yet),
    // then background materialization finishes (done job + materialized draft) -> reloads and opens native editor automatically
    const { useAuth } = await import("@/lib/auth");
    const prevMe = useAuth.getState().me;
    useAuth.setState({ me: { username: "tiny" } as never });
    const origFetch = globalThis.fetch;
    const sent = macEditor({ available: true, embedded: true });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/native-bundle")) return Response.json({ draft: fake.draft });
      return origFetch(url, init);
    });
    const rects = layout();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MemoryRouter initialEntries={["/editor/e1/v1"]}><NleDraftPage id="e1" name="v1" /></MemoryRouter>));
      await flush();
      await flush();
      // Blocked on MaterializeGuardCard while unmaterialized
      expect(sent.filter((m) => m.startsWith("native-editor:open:"))).toHaveLength(0);

      // Materialization finishes externally: draft becomes materialized and done job count increments
      fake.draft = materializedDraft;
      fake.jobs = [{ id: 1, kind: "materialize", variant: "v1", state: "done" }];
      act(() => fake.topics.get("editor")?.(999));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 350));
      });
      await flush();
      await flush();
      await flush();
      // Native Mac reload triggers automatically and opens the materialized draft
      expect(sent.filter((m) => m.startsWith("native-editor:open:"))).toHaveLength(1);
    } finally {
      useAuth.setState({ me: prevMe });
      act(() => root.unmount());
      rects.mockRestore();
      host.remove();
    }
  });
});
