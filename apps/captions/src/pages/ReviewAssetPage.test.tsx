// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { ReviewView } from "@/lib/review";
import { useAuth, type Me } from "@/lib/auth";
import { useChatMode } from "@/lib/chat-mode";
import { useFeedback } from "@/lib/review-feedback";
import { useWorkPrefs } from "@/lib/setup";
import { FeedbackSlot } from "@/components/assistant/FeedbackBar";

// the editor's default keys, so the page never asks the server for the person's own
useWorkPrefs.setState({ prefs: {} as never });

// The Review page in a DOM, with a test plug-in whose panel sends a play plan that skips a span: the page's player
// must skip it as it plays. The server calls are replaced by one fixed view; the plug-in is the only slot.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ view: null as unknown, rates: undefined as Array<{ from: number; to: number; rate: number }> | undefined }));

vi.mock("@/lib/local-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/local-cache")>()),
  useCachedLoad: (key: string | null) => {
    const [data, set] = useState(key?.startsWith("/api/review/") ? h.view : undefined);
    return { data, set, refresh: async () => {} };
  },
}));

vi.mock("@/plugins.gen", async () => {
  const { createElement, useEffect } = await vi.importActual<typeof import("react")>("react");
  // a panel that sends one plan on mount: frames 50 to 75 are cut (at 25 fps, 2 s to 3 s)
  function TinyPanel({ preview }: { preview: { setPlan: (p: unknown) => void } }) {
    useEffect(() => {
      preview.setPlan({ fps: 25, skips: [[50, 75]], mutes: [], holds: [], cards: [], frames: [], ...(h.rates ? { rates: h.rates } : {}) });
    }, [preview]);
    return createElement("p", null, "Tiny panel");
  }
  return { webPlugins: [{ id: "tiny", review: { panels: [{ id: "edits", panel: TinyPanel }] } }] };
});

// imported after the mocks
const { default: ReviewAssetPage } = await import("./ReviewAssetPage");

const version = {
  n: 1,
  name: "Cut",
  duration: 8,
  fps: 25,
  width: 1080,
  height: 1920,
  status: "ready" as const,
  progress: 100,
  bytes: 1000,
  createdAt: 0,
};

const view: ReviewView = {
  asset: {
    id: "a1",
    name: "Asset",
    approval: { status: "none" },
    versions: [version],
    download: false,
    createdAt: 0,
  },
  comments: [],
  manage: true,
  user: "owner",
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  useChatMode.setState({ on: false, shown: false, page: true, bare: false });
  useFeedback.setState({ count: null, current: null, on: false, slot: null, rev: 0, added: null });
  h.rates = undefined;
  vi.unstubAllGlobals();
});

describe("the Review page's player follows a plug-in's play plan", () => {
  it("skips the span the plan names as the playhead reaches it", async () => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = view;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});

    const video = host.querySelector("video") as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    expect(host.textContent).toContain("Tiny panel");

    // play, then the playhead arrives at frame 51 (inside the span): the page's follower jumps it to frame 75
    await act(async () => {
      video!.dispatchEvent(new Event("play"));
    });
    await act(async () => {
      video!.currentTime = 51 / 25;
      video!.dispatchEvent(new Event("seeked"));
    });
    expect(video!.currentTime).toBe(75 / 25);
  });
});

describe("a cut whose faces aren't blurred yet", () => {
  const render = async (v: ReviewView) => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = v;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});
    return host.textContent ?? "";
  };

  it("keeps the previous draft distinct from a new video-only upload", async () => {
    const text = await render({ ...view, asset: { ...view.asset, versions: [
      { ...version, draft: { edit: "earlier", name: "v1" } }, { ...version, n: 2 },
    ] } });
    expect(text).toContain("Video only");
    expect(host!.querySelector('a[href="/editor/earlier/v1"]')).toBeNull();
  });

  it("warns on a share link that is already on, and leaves it on", async () => {
    const share = { token: "t1", enabled: true, download: true };
    await render({ ...view, asset: { ...view.asset, owner: "owner", share, versions: [{ ...version, notBlurred: true }] } });
    expect(host!.querySelector('[title="This link shows a cut whose faces aren\'t blurred yet"]')).not.toBeNull();
  });
});

describe("the voice choices under the player", () => {
  const off = 'button[title="the recording as it is, levelled"]';
  const stems = (fx: string[]) => ({ groups: [{ key: "g1", label: "Mic", mix: 1 }], fx, voice: fx[0] ?? "off", duration: 8 });
  const render = async (v: ReviewView) => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = v;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});
  };

  it("show Off and each enhanced voice when the stems carry one", async () => {
    await render({ ...view, asset: { ...view.asset, versions: [{ ...version, stems: stems(["adobe"]) }] } });
    expect(host!.querySelector(off)).not.toBeNull();
    expect(host!.querySelector('button[title="Adobe voice"]')).not.toBeNull();
  });

  it("show Off and the one enhanced voice for a set from before enhancer lists (no fx)", async () => {
    const older = { groups: [{ key: "g1", label: "Mic", mix: 1 }], voice: "enhanced", duration: 8 } as unknown as ReturnType<typeof stems>;
    await render({ ...view, asset: { ...view.asset, versions: [{ ...version, stems: older }] } });
    expect(host!.querySelector(off)).not.toBeNull();
    expect(host!.querySelector('button[title="Enhanced voice"]')).not.toBeNull();
  });
});

describe("the comment being typed", () => {
  it("stays through a switch of version, and does not follow to another video", async () => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = { ...view, asset: { ...view.asset, versions: [version, { ...version, n: 2 }] } };
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({})))));
    let go!: (to: string) => void;
    function Go() {
      go = useNavigate();
      return null;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1?v=1"]}>
          <Go />
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    const box = () => host!.querySelector<HTMLTextAreaElement>('textarea[placeholder="Write a comment"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), "the jump cut at 0:04");
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const first = box();
    await act(async () => go("/review/a1?v=2"));
    expect(box()).not.toBe(first); // the screen was made again for the other version
    expect(box().value).toBe("the jump cut at 0:04");
    await act(async () => go("/review/a2"));
    expect(box().value).toBe("");
  });
});

describe("submitting a comment snaps focus back to the timeline", () => {
  it("moves focus to the player immediately on Enter and keeps FeedbackSlot mounted without stealing focus back", async () => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    useChatMode.setState({ on: true, shown: true, page: true, bare: false });
    useFeedback.setState({ on: true });
    h.view = view;

    const counts: Array<number | null> = [];
    const unsub = useFeedback.subscribe((s, prev) => {
      if (s.count !== prev.count) counts.push(s.count);
    });

    let resolvePost!: (r: Response) => void;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/review/assets/a1/comments" && init?.method === "POST") {
        return new Promise<Response>((r) => {
          resolvePost = r;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({})));
    });
    vi.stubGlobal("fetch", fetchMock);

    // Mirrors AssistantDock: mounts FeedbackSlot while feedback mode is on and count !== null
    function DockMirror() {
      const feedbackOn = useFeedback((s) => s.on && s.count !== null);
      return feedbackOn ? <FeedbackSlot /> : null;
    }

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <DockMirror />
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});

    const box = host.querySelector<HTMLTextAreaElement>('textarea[placeholder="Comment on this video"]')!;
    expect(box).not.toBeNull();
    box.focus();
    expect(document.activeElement).toBe(box);

    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(box, "Tighten this cut");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

    counts.length = 0;
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    // Focus snaps away from the textarea to the player immediately, before the POST finishes
    const player = host.querySelector<HTMLDivElement>('div[tabindex="-1"]')!;
    expect(player).not.toBeNull();
    expect(document.activeElement).toBe(player);

    // Resolve the POST: count moves 0 -> 1 without dipping to null, and focus stays on the player
    await act(async () => {
      resolvePost(
        new Response(
          JSON.stringify({
            id: "c-new",
            version: 1,
            t: 2,
            text: "Tighten this cut",
            author: "owner",
            createdAt: 1000,
            mine: true,
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    unsub();
    expect(counts).toEqual([1]);
    expect(document.activeElement).toBe(player);
  });
});

describe("isLocalOnThisMac and stable window keydown listener", () => {
  it("gates local playback on localDeviceId when present and falls back to Mac path heuristic when absent", async () => {
    const { isLocalOnThisMac } = await import("./ReviewAssetPage");
    try {
      document.documentElement.dataset.macDevice = "mac-a";
      expect(isLocalOnThisMac({ local: "/Users/alice/clip.mp4", localDeviceId: "mac-a" })).toBe(true);
      expect(isLocalOnThisMac({ local: "/Users/alice/clip.mp4", localDeviceId: "mac-b" })).toBe(false);
      // without localDeviceId, falls back to /Users/ or /Volumes/
      expect(isLocalOnThisMac({ local: "/Volumes/Drive/clip.mp4" })).toBe(true);
      expect(isLocalOnThisMac({ local: "/data/review/a1/v1/source" })).toBe(false);
      // when page has no macDevice id, a version tagged with a device id is not assumed local
      delete document.documentElement.dataset.macDevice;
      expect(isLocalOnThisMac({ local: "/Users/alice/clip.mp4", localDeviceId: "mac-a" })).toBe(false);
      expect(isLocalOnThisMac(undefined)).toBe(false);
    } finally {
      delete document.documentElement.dataset.macDevice;
    }
  });
});

describe("Review version actions", () => {
  const mount = async (v: ReviewView) => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = v;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={["/review/a1"]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
            <Route path="/editor/:id/:name" element={<p data-editor-page>Editor page</p>} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});
  };

  it("reports a failed timeline upload from More while chat is open on the Mac", async () => {
    const notify = vi.spyOn(toast, "error").mockReturnValue("error");
    const { dataset } = document.documentElement;
    dataset.macThisMac = "1";
    dataset.chatMode = "1";
    useChatMode.setState({ on: true, shown: true });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).includes("/timeline?")
      ? Response.json({ error: "Could not read this XML file" }, { status: 400 })
      : Response.json({})));
    try {
      await mount(view);
      const more = host!.querySelector('button[aria-label="More"]')!;
      await act(async () => void more.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true })));
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("Add timeline file"));
      const input = host!.querySelector<HTMLInputElement>('input[accept*=".edl"]')!;
      const pick = vi.spyOn(input, "click").mockImplementation(() => {});
      await act(async () => item!.click());
      expect(pick).toHaveBeenCalledOnce();
      Object.defineProperty(input, "files", { value: [new File(["invalid"], "cut.xml")] });
      await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
      expect(notify).toHaveBeenCalledWith("Could not upload timeline file", { description: "Could not read this XML file" });
    } finally {
      notify.mockRestore();
      delete dataset.macThisMac;
      delete dataset.chatMode;
    }
  });

  it("shows Open in Editor for a standalone symbolic version and opens the confirm dialog on click", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method });
      if (url === "/api/review/assets/a1/v/1/materialize" && init?.method === "POST") {
        return Response.json({ status: "ready", editId: "e1", variant: "v1", editorHref: "/editor/e1/v1" });
      }
      return Response.json({});
    }));

    await mount({
      ...view,
      asset: {
        ...view.asset,
        versions: [
          {
            ...version,
            symbolic: { generator: "animator", materialized: false, manifestRef: "v1/manifest.json" },
          },
        ],
      },
    });

    const openBtn = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Open in Editor",
    );
    expect(openBtn).toBeDefined();

    await act(async () => openBtn!.click());
    expect(document.body.textContent).toContain("Prepare this video for the Editor?");
    expect(calls.some((c) => c.url.includes("/materialize"))).toBe(false);

    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Prepare & Open in Editor",
    )!;
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toContainEqual({ url: "/api/review/assets/a1/v/1/materialize", method: "POST" });
    expect(host!.querySelector("[data-editor-page]")).not.toBeNull();
  });

  it("keeps a direct Link with no modal for a materialized or legacy draft version", async () => {
    await mount({
      ...view,
      asset: {
        ...view.asset,
        versions: [
          {
            ...version,
            draft: { edit: "e1", name: "v1" },
            symbolic: { generator: "closed_pipeline", materialized: true, manifestRef: "drafts/v1/manifest.json" },
          },
        ],
      },
    });

    const link = [...host!.querySelectorAll<HTMLAnchorElement>("a")].find(
      (a) => a.textContent?.trim() === "Open in Editor",
    );
    expect(link).toBeDefined();
    expect(link!.getAttribute("href")).toBe("/editor/e1/v1");
  });

  it("REM-15: uses version.symbolic.editId/variant as draft target when version.draft is absent", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url === "/api/editor/edit-existing/drafts/v2/materialize" && method === "POST") {
        return Response.json({ status: "ready", editId: "edit-existing", variant: "v2", editorHref: "/editor/edit-existing/v2" });
      }
      return new Response(null, { status: 404 });
    });

    await mount({
      ...view,
      asset: {
        ...view.asset,
        versions: [
          {
            ...version,
            // No `draft` property — only `symbolic.editId` & `symbolic.variant`
            symbolic: {
              generator: "closed_pipeline",
              materialized: false,
              manifestRef: "drafts/v2.manifest.json",
              editId: "edit-existing",
              variant: "v2",
            },
          },
        ],
      },
    });

    const openBtn = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Open in Editor",
    )!;
    expect(openBtn).toBeDefined();
    await act(async () => openBtn.click());
    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Prepare & Open in Editor",
    )!;
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toContainEqual({ url: "/api/editor/edit-existing/drafts/v2/materialize", method: "POST" });
    expect(calls.some((c) => c.url.includes("/api/review/assets/a1/v/1/materialize"))).toBe(false);
  });
});

describe("Review playback speed keys (1/2/3) and stability", () => {
  const mountPlayer = async (shown: ReviewView = view, url = "/review/a1") => {
    useAuth.setState({ me: { username: "owner", role: "admin", cloud: false, off: [] } as Me });
    h.view = shown;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/review/:assetId" element={<ReviewAssetPage />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await act(async () => {});
    const video = host.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    let isPaused = true;
    Object.defineProperty(video, "paused", { configurable: true, get: () => isPaused });
    const playSpy = vi.spyOn(video, "play").mockImplementation(() => {
      isPaused = false;
      video.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    const pauseSpy = vi.spyOn(video, "pause").mockImplementation(() => {
      isPaused = true;
      video.dispatchEvent(new Event("pause"));
    });
    return { video, playSpy, pauseSpy };
  };

  it("handles 1 (0.5x/1x toggle), 2 (1x normal without pausing), 3 (1.5x/2x toggle), and ramps L to 8x", async () => {
    const { video, playSpy, pauseSpy } = await mountPlayer();
    const press = async (key: string) => {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    };

    // 3 once -> 1.5x and plays; 3 twice -> 2x; 3 again -> 1.5x
    await press("3");
    expect(video.playbackRate).toBe(1.5);
    expect(video.defaultPlaybackRate).toBe(1.5);
    expect(playSpy).toHaveBeenCalledTimes(1);

    await press("3");
    expect(video.playbackRate).toBe(2);

    await press("3");
    expect(video.playbackRate).toBe(1.5);

    // 2 -> normal 1x without pausing playback
    await press("2");
    expect(video.playbackRate).toBe(1);
    expect(pauseSpy).not.toHaveBeenCalled();

    // 1 -> toggles 0.5x <-> 1x
    await press("1");
    expect(video.playbackRate).toBe(0.5);
    await press("1");
    expect(video.playbackRate).toBe(1);

    // L while playing at 1x ramps the shuttle 2x, 4x, 8x and holds there
    await press("l");
    expect(video.playbackRate).toBe(2);
    await press("l");
    expect(video.playbackRate).toBe(4);
    await press("l");
    expect(video.playbackRate).toBe(8);
    await press("l");
    expect(video.playbackRate).toBe(8);
  });

  it("a speed from 3 lasts until Space pauses; playing again is 1x", async () => {
    const { video, playSpy } = await mountPlayer();
    const press = async (key: string) => {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    };
    await press("3");
    expect(video.playbackRate).toBe(1.5);
    await press(" ");
    expect(video.paused).toBe(true);
    expect(video.playbackRate).toBe(1);
    await press(" ");
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(video.playbackRate).toBe(1);

    // K (stop) ends a key speed too
    await press("3");
    expect(video.playbackRate).toBe(1.5);
    await press("k");
    expect(video.paused).toBe(true);
    expect(video.playbackRate).toBe(1);
    await press(" ");
    expect(video.playbackRate).toBe(1);

    // a speed picked from the menu stays across a pause
    const trigger = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-haspopup") === "menu" && b.textContent?.trim() === "1×",
    )!;
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { button: 0, ctrlKey: false, bubbles: true }));
      trigger.click();
    });
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === "1.5×")!;
    await act(async () => {
      item.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(video.playbackRate).toBe(1.5);
    await press(" ");
    expect(video.paused).toBe(true);
    await press(" ");
    expect(video.playbackRate).toBe(1.5);
  });

  it("defers playbackRate writes while seeking and coalesces rapid seeks until seeked", async () => {
    const { video } = await mountPlayer();
    let seeking = true;
    Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    let cur = 1;
    const writes: number[] = [];
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => cur,
      set: (v: number) => {
        cur = v;
        writes.push(v);
      },
    });

    // Speed key pressed while seeking updates defaultPlaybackRate immediately and applies playbackRate on seeked
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }));
    });
    expect(video.defaultPlaybackRate).toBe(1.5);
    expect(video.playbackRate).toBe(1);

    // Rapid clicks on the timeline bar while seeking coalesce into the final target
    const bar = host!.querySelector<HTMLDivElement>(".group.relative.h-9.cursor-pointer")!;
    expect(bar).not.toBeNull();
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 100,
      bottom: 36,
      width: 100,
      height: 36,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    bar.setPointerCapture = vi.fn();

    await act(async () => {
      bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: 25, pointerId: 1, bubbles: true }));
      bar.dispatchEvent(new PointerEvent("pointerup", { clientX: 25, pointerId: 1, bubbles: true }));
      bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: 50, pointerId: 1, bubbles: true }));
      bar.dispatchEvent(new PointerEvent("pointerup", { clientX: 50, pointerId: 1, bubbles: true }));
    });
    expect(writes).toEqual([]);

    // First seeked flushes the single coalesced target (4s = 50% of 8s); second seeked settles playbackRate
    seeking = false;
    await act(async () => {
      video.dispatchEvent(new Event("seeked"));
    });
    expect(writes).toEqual([4]);
    await act(async () => {
      video.dispatchEvent(new Event("seeked"));
    });
    expect(video.playbackRate).toBe(1.5);
  });

  it("updates transport timecode via timeupdate if requestVideoFrameCallback stalls during playback", async () => {
    const { video } = await mountPlayer();
    // Simulate a video whose rVFC registers but never invokes its callback (WKWebView stall)
    const stalledVfc = vi.fn(() => 1);
    (video as HTMLVideoElement & { requestVideoFrameCallback?: unknown; cancelVideoFrameCallback?: unknown }).requestVideoFrameCallback = stalledVfc;
    (video as HTMLVideoElement & { cancelVideoFrameCallback?: unknown }).cancelVideoFrameCallback = vi.fn();

    await act(async () => {
      video.dispatchEvent(new Event("play"));
    });
    expect(stalledVfc).toHaveBeenCalled();

    await act(async () => {
      video.currentTime = 5;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(host!.textContent).toContain("00:00:05:00");
  });

  it("ignores key repeat on 1/2/3 and matches Digit1-3 codes on non-US layouts", async () => {
    const { video } = await mountPlayer();
    await act(async () => {
      // AZERTY unshifted Digit3 emits '"' as e.key
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\"", code: "Digit3", bubbles: true }));
    });
    expect(video.playbackRate).toBe(1.5);

    // Held key repeats must not toggle speed back and forth
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "3", code: "Digit3", repeat: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "3", code: "Digit3", repeat: true, bubbles: true }));
    });
    expect(video.playbackRate).toBe(1.5);
  });

  it("preserves plan.rates speed edits across playing and seeked events", async () => {
    h.rates = [{ from: 0, to: 100, rate: 2 }];
    const { video } = await mountPlayer();
    await act(async () => {
      video.currentTime = 1;
      video.dispatchEvent(new Event("play"));
    });
    expect(video.playbackRate).toBe(2);

    // Re-entering playing or settling a seek inside the sped-up shot must keep 2x instead of resetting to 1x
    await act(async () => {
      video.dispatchEvent(new Event("playing"));
      video.dispatchEvent(new Event("seeked"));
    });
    expect(video.playbackRate).toBe(2);

    // Combined with 1.5x page speed -> 3x
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }));
      video.dispatchEvent(new Event("playing"));
    });
    expect(video.playbackRate).toBe(3);
  });

  it("resumes at the same second after two readers fail before the next frame", async () => {
    const data = document.documentElement.dataset;
    Object.assign(data, { macLocalFiles: "3", macReviewCache: "1", macLocalHttp: "http://127.0.0.1:8000/window" });
    try {
      const postMessage = async () => ({ state: "ready", path: "/r/.reviews/cut.mp4" });
      vi.stubGlobal("webkit", { messageHandlers: { mediaAccess: { postMessage } } });
      vi.stubGlobal("fetch", async () => new Response("x", { status: 206, headers: { "content-type": "video/mp4" } }));
      const { video, playSpy } = await mountPlayer();
      expect(video.src).toContain(data.macLocalHttp);
      await act(async () => video.play());
      video.currentTime = 5;
      act(() => void video.dispatchEvent(new Event("error")));
      expect(video.src).toContain("ctlocal://media/");
      video.currentTime = 0;
      act(() => void video.dispatchEvent(new Event("error")));
      expect(video.src).toContain("/play");
      act(() => void video.dispatchEvent(new Event("loadedmetadata")));
      expect(video.currentTime).toBe(5);
      expect(playSpy).toHaveBeenCalledTimes(2);
    } finally {
      delete data.macLocalFiles;
      delete data.macReviewCache;
      delete data.macLocalHttp;
    }
  });

  it.each(["/review/a1", "/review/a1?c=note"])("keeps Play during the cache lookup and resumes a stalled stream from disk on %s", async (url) => {
    vi.useFakeTimers();
    const data = document.documentElement.dataset;
    data.macLocalFiles = "3";
    data.macReviewCache = "1";
    try {
      let answer!: (reply: unknown) => void;
      const lookup = new Promise((resolve) => { answer = resolve; });
      const postMessage = vi.fn().mockReturnValueOnce(lookup).mockResolvedValue({ state: "ready", path: "/r/.reviews/cut.mp4" });
      vi.stubGlobal("webkit", { messageHandlers: { mediaAccess: { postMessage } } });
      Element.prototype.scrollIntoView ??= () => {};
      const comments = [{ id: "note", version: 1, t: 4, text: "note", author: "owner", createdAt: 1, mine: true }];
      const { video, playSpy, pauseSpy } = await mountPlayer({ ...view, comments }, url);
      await act(async () => host!.querySelector<HTMLButtonElement>('button[title="Play (space)"]')!.click());
      expect(playSpy).not.toHaveBeenCalled();
      await act(async () => answer({ state: "downloading", received: 1, total: 4 }));
      expect(playSpy).toHaveBeenCalledOnce();
      expect(host!.textContent).toContain("Saving 25%");
      expect(pauseSpy).not.toHaveBeenCalled();
      let cur = 0;
      Object.defineProperties(video, {
        currentTime: { configurable: true, get: () => cur, set: (t) => { cur = t; } },
        readyState: { configurable: true, get: () => 4 },
      });
      await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
      expect(cur).toBe(url.includes("?c=") ? 4 : 0);
      cur = 5;
      await act(async () => { await vi.advanceTimersByTimeAsync(1050); });
      expect(video.src).toContain("/play");
      await act(async () => { video.dispatchEvent(new Event("waiting")); });
      expect(video.src).toContain("ctlocal://media/");
      cur = 0;
      await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
      expect(cur).toBe(5);
      expect(playSpy).toHaveBeenCalledTimes(2);
    } finally {
      delete data.macLocalFiles;
      delete data.macReviewCache;
      vi.useRealTimers();
    }
  });

  it("a second comment immediately replaces a stalled seek and Play starts there", async () => {
    const comments = [4, 6].map((t) => ({ id: String(t), version: 1, t, text: String(t), author: "owner", createdAt: t, mine: true }));
    const { video, playSpy } = await mountPlayer({ ...view, comments });
    Element.prototype.scrollIntoView ??= () => {};
    let cur = 0;
    Object.defineProperties(video, {
      currentTime: { configurable: true, get: () => cur, set: (t) => { cur = t; } },
      seeking: { configurable: true, get: () => cur !== 0 },
      readyState: { configurable: true, get: () => 1 },
    });
    for (const t of [4, 6]) {
      const button = [...host!.querySelectorAll("button")].find((b) => b.textContent === `00:00:0${t}:00`);
      await act(async () => button!.click());
      expect(cur).toBe(t);
    }
    await act(async () => host!.querySelector<HTMLButtonElement>('button[title="Play (space)"]')!.click());
    expect(playSpy).toHaveBeenCalledOnce();
    expect(cur).toBe(6);
  });

  it("jumps to the start and end, nudges by 1 and 5 frames, and goes comment to comment with ⇧↑ / ⇧↓", async () => {
    const at = (id: string, t: number) => ({ id, version: 1, t, text: id, author: "owner", createdAt: t, resolved: false });
    const { video } = await mountPlayer({ ...view, comments: [at("late", 5), at("early", 2)] } as ReviewView);
    Element.prototype.scrollIntoView ??= () => {};
    Object.defineProperty(video, "seeking", { configurable: true, get: () => false });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
    let cur = 3;
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => cur, set: (v: number) => void (cur = v) });
    const press = async (key: string, code = key, shiftKey = false) => {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key, code, shiftKey, bubbles: true }));
      });
    };
    await press("Home");
    expect(cur).toBe(0);
    await press("End");
    expect(cur).toBeCloseTo(8, 2);
    await press("ArrowUp", "ArrowUp", true);
    expect(cur).toBe(5);
    await press("ArrowUp", "ArrowUp", true);
    expect(cur).toBe(2);
    await press("ArrowDown", "ArrowDown", true);
    expect(cur).toBe(5);
    const frame = () => Math.floor(cur * 25 + 1e-6);
    await press(".", "Period");
    expect(frame()).toBe(126);
    await press(">", "Period", true);
    expect(frame()).toBe(131);
    await press(",", "Comma");
    expect(frame()).toBe(130);
  });

  it("shows the scrub strip's frame under the pointer above the scrubber", async () => {
    const withStrip = { ...view, asset: { ...view.asset, versions: [{ ...version, sprite: { w: 256, h: 144, frames: 20 } }] } };
    await mountPlayer(withStrip as ReviewView);
    const tip = [...host!.querySelectorAll<HTMLDivElement>("div[aria-hidden]")].find((d) => d.style.backgroundImage.includes("/v/1/sprite"))!;
    expect(tip).toBeDefined();
    const bar = tip.parentElement!;
    bar.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 36, right: 200, bottom: 36, x: 0, y: 0, toJSON() {} });
    await act(async () => {
      bar.dispatchEvent(new PointerEvent("pointermove", { clientX: 100, bubbles: true }));
    });
    expect(tip.style.display).toBe("block");
    expect(tip.style.left).toBe("100px");
    expect(tip.style.backgroundPosition).toBe(`${(10 / 19) * 100}% 0px`);
  });

  it("clears an active shuttle and returns focus to the player when picking a speed from the menu", async () => {
    const { video } = await mountPlayer();
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
      });
    }
    expect(video.playbackRate).toBe(2);
    expect(host!.textContent).toContain("▶▶ 2×");

    const trigger = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-haspopup") === "menu" && b.textContent?.trim() === "2×",
    )!;
    expect(trigger).toBeDefined();
    trigger.focus();

    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { button: 0, ctrlKey: false, bubbles: true }));
      trigger.click();
    });
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.trim() === "0.5×",
    );
    expect(item).toBeDefined();
    await act(async () => {
      item!.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(video.playbackRate).toBe(0.5);
    expect(host!.textContent).not.toContain("▶▶");
    const playerDiv = host!.querySelector<HTMLDivElement>('div[tabindex="-1"]')!;
    expect(document.activeElement).toBe(playerDiv);
  });

  it("pauses during drag-scrubbing, resumes on release, cancels resume on ArrowRight, and self-heals a frozen clock", async () => {
    vi.useFakeTimers();
    try {
      const { video, playSpy, pauseSpy } = await mountPlayer();
      Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
      const bar = host!.querySelector<HTMLDivElement>(".group.relative.h-9.cursor-pointer")!;
      vi.spyOn(bar, "getBoundingClientRect").mockReturnValue({
        left: 0, top: 0, right: 100, bottom: 36, width: 100, height: 36, x: 0, y: 0, toJSON: () => {},
      });
      bar.setPointerCapture = vi.fn();

      // Start playback
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      });
      expect(playSpy).toHaveBeenCalledTimes(1);
      expect(host!.querySelector('button[title="Pause (space)"]')).not.toBeNull();

      // Drag-scrub pauses the underlying <video> while keeping transport in active scrub-resume mode, then resumes on release
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: 25, buttons: 1, pointerId: 1, bubbles: true }));
        bar.dispatchEvent(new PointerEvent("pointermove", { clientX: 30, buttons: 1, pointerId: 1, bubbles: true }));
      });
      expect(pauseSpy).toHaveBeenCalledTimes(1);
      expect(host!.querySelector('button[title="Pause (space)"]')).not.toBeNull();

      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerup", { clientX: 40, pointerId: 1, bubbles: true }));
        vi.advanceTimersByTime(10);
      });
      expect(playSpy).toHaveBeenCalledTimes(2);

      // Pressing ArrowRight mid-scrub cancels resume and syncs the button back to Play
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: 50, buttons: 1, pointerId: 2, bubbles: true }));
        bar.dispatchEvent(new PointerEvent("pointermove", { clientX: 55, buttons: 1, pointerId: 2, bubbles: true }));
      });
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(host!.querySelector('button[title="Play (space)"]')).not.toBeNull();

      // Restart playback with a frozen currentTime: 650ms baseline -> 1300ms nudges play() -> 1950ms pause/play self-heals without dropping playing state
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      });
      const beforeStallPlays = playSpy.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      expect(playSpy.mock.calls.length).toBeGreaterThanOrEqual(beforeStallPlays + 2);
      expect(host!.querySelector('button[title="Pause (space)"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skims remote drags with fastSeek from pointerdown and settles exact frame on pointerup", async () => {
    vi.useFakeTimers();
    try {
      const { video } = await mountPlayer();
      let seeking = false;
      let cur = 2;
      const exact: number[] = [];
      const fast: number[] = [];
      Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking });
      Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => cur,
        set: (v: number) => {
          cur = v;
          exact.push(v);
        },
      });
      (video as HTMLVideoElement & { fastSeek?: (t: number) => void }).fastSeek = (v: number) => {
        cur = v;
        fast.push(v);
      };

      const bar = host!.querySelector<HTMLDivElement>(".group.relative.h-9.cursor-pointer")!;
      vi.spyOn(bar, "getBoundingClientRect").mockReturnValue({
        left: 0, top: 0, right: 100, bottom: 36, width: 100, height: 36, x: 0, y: 0, toJSON: () => {},
      });
      bar.setPointerCapture = vi.fn();

      // Short drag (< 0.5 s) over a non-local stream uses fastSeek immediately from pointerdown
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: 28, buttons: 1, pointerId: 1, bubbles: true }));
      });
      expect(fast).toEqual([2.24]);
      expect(exact).toEqual([]);

      // While stuck seeking, the 250 ms watchdog also skims with fastSeek rather than forcing an exact seek
      seeking = true;
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointermove", { clientX: 31, buttons: 1, pointerId: 1, bubbles: true }));
        vi.advanceTimersByTime(260);
      });
      expect(fast).toEqual([2.24, 2.48]);
      expect(exact).toEqual([]);

      // Releasing lands on the exact target frame
      seeking = false;
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerup", { clientX: 35, pointerId: 1, bubbles: true }));
      });
      expect(exact).toEqual([2.8]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps slowSeek enabled across fast keyframe skims on a local video and defers play() until seeked", async () => {
    vi.useFakeTimers();
    const origLocalFiles = document.documentElement.dataset.macLocalFiles;
    const origReviewCache = document.documentElement.dataset.macReviewCache;
    try {
      document.documentElement.dataset.macLocalFiles = "3";
      document.documentElement.dataset.macReviewCache = "1";
      (window as unknown as { webkit?: unknown }).webkit = {
        messageHandlers: { mediaAccess: { postMessage: async () => ({ state: "ready", path: "/r/.reviews/dl-local.mp4" }) } },
      };
      vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 206, headers: { "content-type": "video/mp4" } })));

      const { video, playSpy } = await mountPlayer();
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(video.src).toContain("ctlocal://media/");

      let seeking = false;
      let cur = 2;
      const exact: number[] = [];
      const fast: number[] = [];
      Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking });
      Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => cur,
        set: (v: number) => { cur = v; exact.push(v); },
      });
      (video as HTMLVideoElement & { fastSeek?: (t: number) => void }).fastSeek = (v: number) => {
        cur = v;
        fast.push(v);
      };

      const bar = host!.querySelector<HTMLDivElement>(".group.relative.h-9.cursor-pointer")!;
      vi.spyOn(bar, "getBoundingClientRect").mockReturnValue({
        left: 0, top: 0, right: 100, bottom: 36, width: 100, height: 36, x: 0, y: 0, toJSON: () => {},
      });
      bar.setPointerCapture = vi.fn();

      let nowMs = 1000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      try {
        // A slow exact seek (> 120 ms) on a local file marks it as slow-seeking
        await act(async () => {
          bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: 28, buttons: 1, pointerId: 1, bubbles: true }));
          nowMs += 300;
          video.dispatchEvent(new Event("seeked"));
        });
        expect(exact).toEqual([2.24]);
        expect(fast).toEqual([]);

        // Subsequent short drags (< 0.5 s) now use fastSeek, and a fast 10 ms fastSeek does NOT clear slowSeek
        await act(async () => {
          bar.dispatchEvent(new PointerEvent("pointermove", { clientX: 30, buttons: 1, pointerId: 1, bubbles: true }));
          nowMs += 10;
          video.dispatchEvent(new Event("seeked"));
          bar.dispatchEvent(new PointerEvent("pointermove", { clientX: 32, buttons: 1, pointerId: 1, bubbles: true }));
        });
        expect(fast).toEqual([2.4, 2.56]);
        expect(exact).toEqual([2.24]);
      } finally {
        nowSpy.mockRestore();
      }
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerup", { clientX: 32, pointerId: 1, bubbles: true }));
      });

      // Clicking while playing when pointerdown is still seeking defers play() until seeked drains pendingSeek
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      });
      const playsBefore = playSpy.mock.calls.length;
      seeking = true;
      await act(async () => {
        bar.dispatchEvent(new PointerEvent("pointerdown", { clientX: 50, buttons: 1, pointerId: 2, bubbles: true }));
        bar.dispatchEvent(new PointerEvent("pointerup", { clientX: 50, pointerId: 2, bubbles: true }));
      });
      expect(playSpy.mock.calls.length).toBe(playsBefore);

      // First seeked dispatches the queued exact seek (4 s); second seeked resumes playback
      seeking = false;
      await act(async () => {
        video.dispatchEvent(new Event("seeked"));
      });
      expect(playSpy.mock.calls.length).toBe(playsBefore);
      await act(async () => {
        video.dispatchEvent(new Event("seeked"));
      });
      expect(playSpy.mock.calls.length).toBe(playsBefore + 1);
    } finally {
      if (origLocalFiles === undefined) delete document.documentElement.dataset.macLocalFiles;
      else document.documentElement.dataset.macLocalFiles = origLocalFiles;
      if (origReviewCache === undefined) delete document.documentElement.dataset.macReviewCache;
      else document.documentElement.dataset.macReviewCache = origReviewCache;
      delete (window as unknown as { webkit?: unknown }).webkit;
      vi.useRealTimers();
    }
  });

  it("shows a Streaming badge when Mac caching is blocked by a disconnected disk", async () => {
    const origLocalFiles = document.documentElement.dataset.macLocalFiles;
    const origReviewCache = document.documentElement.dataset.macReviewCache;
    try {
      document.documentElement.dataset.macLocalFiles = "3";
      document.documentElement.dataset.macReviewCache = "1";
      (window as unknown as { webkit?: unknown }).webkit = {
        messageHandlers: { mediaAccess: { postMessage: async () => ({ state: "disk_away" }) } },
      };
      await mountPlayer();
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(host!.textContent).toContain("Streaming");
    } finally {
      if (origLocalFiles === undefined) delete document.documentElement.dataset.macLocalFiles;
      else document.documentElement.dataset.macLocalFiles = origLocalFiles;
      if (origReviewCache === undefined) delete document.documentElement.dataset.macReviewCache;
      else document.documentElement.dataset.macReviewCache = origReviewCache;
      delete (window as unknown as { webkit?: unknown }).webkit;
    }
  });
});
