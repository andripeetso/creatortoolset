// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Design } from "@contracts/design";
import { useAuth } from "@/lib/auth";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Auto-layout hug box with text whose width grows once fonts finish loading
const design: Design = {
  id: "d-readonly",
  owner: "owner",
  name: "Tiny Acrobatics Poster",
  kind: "carousel",
  format: "portrait",
  width: 1080,
  height: 1350,
  pictures: [],
  createdAt: 1,
  updatedAt: 1,
  pages: [
    {
      id: "p1",
      x: 0,
      y: 0,
      w: 1080,
      h: 1350,
      background: "#ffffff",
      layers: [
        {
          id: "box1",
          type: "group",
          box: true,
          x: 40,
          y: 40,
          w: 120,
          h: 80,
          layout: { dir: "row", gap: 8, pad: [12, 12, 12, 12] },
          sizing: { w: "hug", h: "hug" },
          layers: [
            {
              id: "t1",
              type: "text",
              text: "Tiny Acrobatics",
              font: "Inter",
              size: 48,
              color: "#111111",
              align: "left",
              x: 0,
              y: 0,
              w: 100,
              h: 56,
              sizing: { w: "hug", h: "hug" },
            },
          ],
        },
      ],
    },
  ],
};

let fontMultiplier = 8;
let measured = 0;
const saveDesign = vi.fn(async () => {
  throw Object.assign(new Error("Forbidden"), { status: 403 });
});
const toastSpy = vi.fn();

vi.mock("sonner", () => ({ toast: (...args: unknown[]) => toastSpy(...args) }));
vi.mock("@/lib/design/draw", async (real) => {
  const actual = await real<typeof import("@/lib/design/draw")>();
  return {
    ...actual,
    measureWords: (_font: string, s: string) => {
      measured++;
      return s.length * fontMultiplier;
    },
    forgetWords: () => {},
  };
});
vi.mock("@/lib/designs", async (real) => ({
  ...(await real<typeof import("@/lib/designs")>()),
  getDesign: vi.fn(async () => design),
  saveDesign: (...args: Parameters<typeof saveDesign>) => saveDesign(...args),
}));
vi.mock("@/components/design/Stage", () => ({ Stage: () => null }));
vi.mock("@/components/AppBar", () => ({
  AppBar: ({ children, trail }: { children?: React.ReactNode; trail?: React.ReactNode }) => (
    <header>
      {trail}
      {children}
    </header>
  ),
}));
const noFonts = vi.hoisted(() => [] as never[]);
vi.mock("@/lib/design/own-fonts", async (real) => ({
  ...(await real<typeof import("@/lib/design/own-fonts")>()),
  useOwnFonts: () => noFonts,
}));
vi.mock("@/lib/local-cache", () => ({ useCachedLoad: () => ({ data: null, refresh: async () => {} }) }));
vi.mock("@/lib/sync", async (real) => ({ ...(await real<typeof import("@/lib/sync")>()), onTopic: () => () => {} }));

const { DesignEditor } = await import("./DesignPage");

let root: Root | undefined;
let host: HTMLDivElement | undefined;
// one resolver per document.fonts.load call: DesignPage asks for every app font, and all must settle for the relayout
let fontLoads: Array<() => void> = [];
const resolveFonts = () => {
  for (const r of fontLoads.splice(0)) r();
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  fontMultiplier = 8;
  measured = 0;
  fontLoads = [];
  saveDesign.mockClear();
  toastSpy.mockClear();
  // Read-only viewer (plain browser viewOnly / Read access to Designer -> canChange(me, "design") === false -> locked === true)
  useAuth.setState({
    required: true,
    me: { username: "viewer", role: "user", cloud: false, viewOnly: true, off: [] },
  });
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      load: () =>
        new Promise<unknown[]>((r) => {
          fontLoads.push(() => r([]));
        }),
    },
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = undefined;
  vi.useRealTimers();
});

describe("DesignPage read-only (locked) auto-save prevention", () => {
  it("never triggers PUT /api/designs/:id, 'Not saved', or unmount/pagehide flush after font-load relayout", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <DesignEditor id="d-readonly" onDone={() => {}} />
        </MemoryRouter>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("Tiny Acrobatics Poster");
    expect(saveDesign).not.toHaveBeenCalled();

    // Fonts finish loading with wider glyphs -> the words are measured again and the layout updates hist.now
    fontMultiplier = 22;
    const before = measured;
    await act(async () => {
      resolveFonts();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fontLoads).toHaveLength(0);
    expect(measured).toBeGreaterThan(before);

    // Advance well past the 700ms auto-save debounce
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
    });

    expect(saveDesign).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Not saved");
    expect(document.querySelector('[role="alert"]')).toBeNull();

    // pagehide and unmount must also never flush a save or show a "Not saved" toast
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      root!.unmount();
      root = undefined;
      await Promise.resolve();
    });

    expect(saveDesign).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
  });
});
