// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Design } from "@contracts/design";
import { useAuth } from "@/lib/auth";
import { ShareThemeProvider } from "@/components/ShareTheme";
import { SHARE_THEME_KEY } from "@/lib/share-theme";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const plain: Design = {
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  owner: "tinyacrobatics",
  name: "Tiny Acrobatics carousel",
  kind: "carousel",
  format: "portrait",
  width: 1080,
  height: 1350,
  pictures: [],
  createdAt: 1,
  updatedAt: 1,
  pages: [{ id: "p1", x: 0, y: 0, w: 1080, h: 1350, background: "#1d3557", layers: [{ id: "l1", type: "text", text: "Roll the mat out", font: "Inter", size: 96, color: "#ffffff", align: "left", x: 90, y: 480, w: 900, h: 120 }] }],
};
const kept: Design = { ...plain, native: { at: 1700, size: 2305, frames: [{ name: "Cover", w: 1080, h: 1350 }, { name: "Try it today", w: 1080, h: 1350 }] } };

let served = plain;
vi.mock("@/lib/designs", async (real) => ({ ...(await real<typeof import("@/lib/designs")>()), getDesign: vi.fn(async () => served) }));
vi.mock("@/lib/design/own-fonts", async (real) => ({
  ...(await real<typeof import("@/lib/design/own-fonts")>()),
  loadOwnFonts: async () => {},
  ownFonts: () => [{ id: "0123456789abcdef", family: "Tiny Acrobatics Display" }],
}));
/** The server's word that a design changed (sync topic "designs"), as the page hears it. */
let designsChanged: () => void = () => {};
vi.mock("@/lib/sync", async (real) => ({
  ...(await real<typeof import("@/lib/sync")>()),
  onTopic: (_topic: string, heard: () => void) => {
    designsChanged = heard;
    return () => void (designsChanged = () => {});
  },
}));
vi.mock("@/components/AppBar", () => ({
  AppBar: ({ children, trail }: { children?: React.ReactNode; trail?: React.ReactNode }) => (
    <header>
      {trail}
      {children}
    </header>
  ),
}));

const { DesignGate } = await import("./NativeDesignPage");

/** The Mac app as the page meets it: its mark on <html>, and what it is asked. */
const asks: string[] = [];
const scoped: { scope: string; action: string; discard?: boolean; expected?: number }[] = [];
function unpack(m: string) {
  const prefix = "native-designer:session:";
  return m.startsWith(prefix) ? "native-designer:" + JSON.parse(m.slice(prefix.length)).action : m;
}
function macApp(designer: boolean, supportsScope = true, answer?: (action: string) => object | undefined) {
  if (!designer) return;
  document.documentElement.dataset.macNativeDesigner = "1";
  (window as unknown as { webkit?: unknown }).webkit = {
    messageHandlers: {
      thisMac: {
        postMessage: async (m: string) => {
          if (m.startsWith("native-designer:session:")) scoped.push(JSON.parse(m.slice("native-designer:session:".length)));
          asks.push(unpack(m));
          if (m === "native-designer:status") return { available: true, scoped: supportsScope, open: false, designId: null, dirty: false };
          return answer?.(unpack(m)) ?? { ok: true };
        },
      },
    },
  };
}
const press = async (label: string) => {
  await act(async () => void [...host!.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
};
const says = (detail: object) => act(async () => void window.dispatchEvent(new CustomEvent("mac-native-designer", { detail })));

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const show = async (design: Design, copy?: { open: (d: Design) => void; approvedAt?: number }) => {
  served = design;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<DesignGate id={design.id} copy={copy} page={() => <p>the page's own designer</p>} />));
  // the design, then the Mac app's answer
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  asks.length = 0;
  scoped.length = 0;
  useAuth.setState({ required: true, me: { username: "tinyacrobatics", role: "user", cloud: false, off: [] } });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = host = undefined;
  delete document.documentElement.dataset.macNativeDesigner;
  delete (window as unknown as { webkit?: unknown }).webkit;
  vi.useRealTimers();
});

describe("where a design opens", () => {
  it("only the open Designer can change the app's appearance and the choice persists", async () => {
    macApp(true);
    served = kept;
    const rootElement = document.documentElement;
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.append(meta);
    const storage = new Map([[SHARE_THEME_KEY, "light"]]);
    vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    try {
      await act(async () => root!.render(
        <MemoryRouter><ShareThemeProvider><DesignGate id={kept.id} page={() => null} /></ShareThemeProvider></MemoryRouter>,
      ));
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
      const scope = scoped.find((a) => a.action.startsWith("open:"))!.scope;
      expect(scoped).toContainEqual({ action: "theme-fixed", scope });
      const event = { type: "theme", designId: kept.id, scope, choice: "dark" };
      await says({ ...event, scope: "previous" });
      await says({ ...event, scope: undefined });
      await says({ ...event, choice: "invalid" });
      expect(localStorage.getItem(SHARE_THEME_KEY)).toBe("light");
      await says(event);
      expect(meta.content).toBe("#0b0b10");
      expect(rootElement.classList.contains("dark")).toBe(true);
      expect(localStorage.getItem(SHARE_THEME_KEY)).toBe("dark");
      await says({ ...event, choice: "light" });
      expect(meta.content).toBe("#fafafa");
      await says({ ...event, choice: "system" });
      expect(localStorage.getItem(SHARE_THEME_KEY)).toBe("system");
      expect(scoped).toContainEqual({ action: "theme-system", scope });
      expect(scoped.filter((a) => a.action.startsWith("open:"))).toHaveLength(1);
    } finally {
      meta.remove();
      vi.unstubAllGlobals();
      rootElement.classList.remove("dark");
      rootElement.style.removeProperty("color-scheme");
    }
  });

  it("with no Designer here: the page's own designer, and a design the Designer keeps as its frames' pictures", async () => {
    macApp(false);
    await show(plain);
    expect(host!.textContent).toContain("the page's own designer");
    await act(async () => root!.unmount());

    await show(kept);
    expect(host!.textContent).not.toContain("the page's own designer");
    expect(host!.textContent).toContain("edited in the Designer of the Creator Toolset Mac app");
    const pictures = [...host!.querySelectorAll("img")].map((i) => i.getAttribute("src"));
    // each frame as the Designer last drew it; the address names that save
    expect(pictures).toEqual([`/api/designs/${kept.id}/native/frames/0?v=1700`, `/api/designs/${kept.id}/native/frames/1?v=1700`]);
    expect(host!.textContent).toContain("Export 2 PNGs");
    expect(asks).toEqual([]);
  });

  it("keeps saved slides readable in a Mac app that predates scoped saves", async () => {
    macApp(true, false);
    await show(kept);
    expect(host!.textContent).toContain("Update the Mac app to edit");
    expect(host!.querySelectorAll("img")).toHaveLength(2);
    expect(asks).toEqual(["native-designer:status"]);
  });

  it("in a Mac app with the Designer: opened there, rebuilt from its frames the first time, saved a moment after each change and when left", async () => {
    macApp(true);
    await show(plain);
    expect(host!.textContent).not.toContain("the page's own designer");
    // converting is for good: nothing is opened there before the person says so
    expect(host!.textContent).toContain("Open this design in the new Designer?");
    expect(asks.some((a) => a.startsWith("native-designer:open:"))).toBe(false);
    await press("Convert and open");
    const opened = asks.find((a) => a.startsWith("native-designer:open:"))!;
    const sent = JSON.parse(opened.slice("native-designer:open:".length)) as { designId: string; rect: object; script?: { steps: Array<{ command: string }>; pictures: string[] } };
    expect(sent.designId).toBe(plain.id);
    // the person's own font goes along by its address, for the Designer to be handed
    expect((sent as { fonts?: string[] }).fonts).toContain("/api/designs/fonts/0123456789abcdef");
    // it never had a document there: the commands that rebuild its frames go with the ask
    expect(sent.script!.steps.length).toBeGreaterThan(0);
    expect(JSON.stringify(sent.script!.steps)).toContain("Roll the mat out");

    // a change in the Designer: said at once, saved by itself after a moment (the document only: no frames drawn mid-work)
    await says({ type: "dirty", designId: plain.id, dirty: true });
    expect(host!.textContent).toContain("Not saved");
    expect(asks).not.toContain("native-designer:save-quick");
    await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    expect(asks).toContain("native-designer:save-quick");
    // changed again while that save was on its way: the Mac app says it is still changed, and it is saved once more
    await says({ type: "dirty", designId: plain.id, dirty: true });
    expect(host!.textContent).toContain("Not saved");
    await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    expect(asks.filter((a) => a === "native-designer:save-quick")).toHaveLength(2);
    await says({ type: "dirty", designId: plain.id, dirty: false });
    expect(host!.textContent).not.toContain("Not saved");
    asks.length = 0;
    await says({ type: "dirty", designId: plain.id, dirty: true });
    await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    // another design's news is not this page's
    await says({ type: "dirty", designId: "another", dirty: true });
    await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    expect(asks.filter((a) => a === "native-designer:save-quick")).toHaveLength(1);
    await says({ type: "dirty", designId: plain.id, dirty: false });

    // the bridge verifies and saves on close, even if the last dirty event is late
    await says({ type: "dirty", designId: plain.id, dirty: true });
    await act(async () => root!.unmount());
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(asks.at(-1)).toBe("native-designer:close");
  });

  it.each(["rename", "autosave", "close"])("waits for the first native save before renaming during %s", async (action) => {
    let confirm!: (result: object) => void;
    const firstSave = new Promise<object>((resolve) => { confirm = resolve; });
    macApp(true, true, (m) => m === "native-designer:save-quick" ? firstSave : undefined);
    await show(plain);
    await press("Convert and open");
    await says({ type: "dirty", designId: plain.id, dirty: true });
    if (action === "autosave") await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    const put = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ...kept, name: "Cover" }));
    try {
      const field = host!.querySelector<HTMLInputElement>('[aria-label="Design name"]')!;
      await act(async () => {
        field.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Cover");
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.blur();
      });
      expect(asks.filter((m) => m === "native-designer:save-quick")).toHaveLength(1);
      expect(put).not.toHaveBeenCalled();
      if (action === "close") {
        await act(async () => root!.unmount());
        expect(put).toHaveBeenCalledOnce();
      }
      await act(async () => confirm({ ok: true, at: 1700 }));
      expect(put).toHaveBeenCalledOnce();
      expect(put).toHaveBeenCalledWith(`/api/designs/${plain.id}`, expect.objectContaining({ method: "PUT", body: JSON.stringify({ name: "Cover" }) }));
      if (action !== "close") expect(field.value).toBe("Cover");
    } finally { put.mockRestore(); }
  });

  it("only replaces changed original pages after Keep mine and checks the version shown", async () => {
    macApp(true, true, (m) => m === "native-designer:save-original" ? { ok: true, at: 1800 } : undefined);
    await show(plain);
    await press("Convert and open");
    served = { ...plain, updatedAt: 1500, name: "Renamed" };
    await says({ type: "save_error", designId: plain.id, changed: true });
    expect(host!.textContent).toContain("original design changed");
    expect(host!.textContent).not.toContain("Take that version");
    await act(async () => void (await vi.advanceTimersByTimeAsync(16000)));
    expect(scoped.some((m) => m.action.startsWith("save"))).toBe(false);
    await press("Keep mine");
    expect(scoped.find((m) => m.action === "save-original")?.expected).toBe(1500);
    expect(host!.textContent).not.toContain("original design changed");
  });

  it.each([false, true])("checks a save made while the file opens (local edits: %s)", async (dirty) => {
    macApp(true, true, (m) => {
      if (!m.startsWith("native-designer:open:")) return;
      served = { ...kept, native: { ...kept.native!, at: 2000 } };
      designsChanged();
      return { ok: true, at: 1700, dirty };
    });
    await show(kept);
    const reload = scoped.find((call) => call.action === "reload");
    if (dirty) {
      expect(reload).toBeUndefined();
      expect(host!.textContent).toContain("Keep mine");
    } else expect(reload).toMatchObject({ expected: 2000, discard: false });
  });

  it("a save made somewhere else while it is open: taken at once when nothing changed here, and the person's pick when something did", async () => {
    macApp(true);
    await show(kept);
    const elsewhere = async (at: number) => {
      served = { ...kept, native: { ...kept.native!, at } };
      await act(async () => designsChanged());
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    };
    // the assistant handed in a newer document, and nothing was changed here: the Designer takes it
    await elsewhere(2000);
    expect(asks).toContain("native-designer:reload");
    expect(host!.textContent).not.toContain("changed somewhere else");

    // again, but with a change made here: neither is thrown away without a word
    asks.length = 0;
    await says({ type: "dirty", designId: kept.id, dirty: true });
    await elsewhere(3000);
    expect(asks).not.toContain("native-designer:reload");
    expect(host!.textContent).toContain("changed somewhere else");
    await act(async () => void [...host!.querySelectorAll("button")].find((b) => b.textContent === "Keep mine")!.click());
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(asks).toContain("native-designer:save-over");
    expect(host!.textContent).not.toContain("changed somewhere else");

    // this page's own save is not "somewhere else"
    asks.length = 0;
    await says({ type: "saved", designId: kept.id, frames: 2, at: 4000 });
    await elsewhere(4000);
    expect(asks).not.toContain("native-designer:reload");
    expect(host!.textContent).not.toContain("changed somewhere else");
  });

  it("asks before discarding an edit detected by the bridge before the next poll", async () => {
    macApp(true);
    await show(kept);
    const handler = (window as unknown as { webkit: { messageHandlers: { thisMac: { postMessage: (m: string) => Promise<object> } } } }).webkit.messageHandlers.thisMac;
    const real = handler.postMessage;
    handler.postMessage = async (m) => {
      const reply = await real(m);
      if (unpack(m) === "native-designer:reload" && !scoped.at(-1)?.discard) return { ok: false, changed: true };
      return reply;
    };
    served = { ...kept, native: { ...kept.native!, at: 2000 } };
    await act(async () => designsChanged());
    expect(host!.textContent).toContain("changed somewhere else");
    expect(scoped.find((r) => r.action === "reload")).toMatchObject({ discard: false, expected: 2000 });
    await press("Take that version");
    expect(scoped.filter((r) => r.action === "reload").at(-1)).toMatchObject({ discard: true, expected: 2000 });
    expect(host!.textContent).not.toContain("changed somewhere else");
  });

  it("uses a separate scope for each opening, exposes the selection and finishes pictures after autosave", async () => {
    macApp(true);
    await show(kept);
    const firstScope = scoped.find((call) => call.action.startsWith("open:"))!.scope;
    await says({ type: "selection", designId: kept.id, scope: firstScope, ids: [4, 12] });
    expect(host!.querySelector("[data-picked]")?.textContent).toContain("4, 12");
    await says({ type: "saved", designId: kept.id, scope: firstScope, frames: 2, pending: true });
    await says({ type: "dirty", designId: kept.id, scope: firstScope, dirty: false });
    await act(async () => void (await vi.advanceTimersByTimeAsync(4500)));
    expect(asks).toContain("native-designer:save");
    await act(async () => root!.unmount());
    expect(scoped.find((call) => call.action === "close")?.scope).toBe(firstScope);
    await show(kept);
    expect(scoped.filter((call) => call.action.startsWith("open:")).at(-1)?.scope).not.toBe(firstScope);
    await says({ type: "dirty", designId: kept.id, scope: firstScope, dirty: true });
    expect(host!.textContent).not.toContain("Not saved");
  });

  it("converts an independent copy and asks again if it changed on the way to opening it", async () => {
    macApp(true);
    const open = vi.fn();
    await show(plain, { open });
    const copy = { ...plain, id: "abcde000-d9cb-469f-a165-70867728950e", updatedAt: 21 };
    const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(copy));
    try {
      await press("Convert a copy");
      expect(post).toHaveBeenCalledWith(`/api/designs/${plain.id}/conversion-copy`, expect.objectContaining({ method: "POST", body: JSON.stringify({ since: 1 }) }));
      expect(open).toHaveBeenCalledWith(copy);
      expect(scoped.some((m) => m.action.startsWith("open:"))).toBe(false);
      await act(async () => root!.unmount());
      await show(copy, { open, approvedAt: 21 });
      expect(scoped.find((m) => m.action.startsWith("open:"))?.action).toContain(copy.id);
      await act(async () => root!.unmount());
      await show({ ...copy, updatedAt: 22 }, { open, approvedAt: 21 });
      expect(host!.textContent).toContain("Convert a copy");
    } finally { post.mockRestore(); }
  });

  it("reviews the latest original after a copy conflict and retries with its revision", async () => {
    macApp(true);
    const open = vi.fn();
    await show(plain, { open });
    const latest = { ...plain, name: "Revised cover", updatedAt: 42, pages: [{ ...plain.pages[0]!, layers: [] }] };
    const copy = { ...latest, id: "abcde000-d9cb-469f-a165-70867728950e", updatedAt: 43 };
    const post = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ design: latest }, { status: 409 }))
      .mockResolvedValueOnce(Response.json(copy));
    try {
      await press("Convert a copy");
      expect(host!.textContent).toContain("Review the latest version");
      expect(open).not.toHaveBeenCalled();
      expect(scoped.some((m) => m.action.startsWith("open:"))).toBe(false);
      await press("Convert a copy");
      expect(post.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ since: 1 }, { since: 42 }]);
      expect(open).toHaveBeenCalledWith(copy);
    } finally { post.mockRestore(); }
  });

  it("warns about lost styling on an otherwise empty frame", async () => {
    macApp(true);
    await show({ ...plain, pages: [{ ...plain.pages[0]!, layers: [], vignette: 80, safe: ["reel"] }] });
    expect(host!.textContent).toContain("Convert and open");
    expect(asks.some((m) => m.startsWith("native-designer:open:"))).toBe(false);
  });

  it("never fetches old artwork after a failed export", async () => {
    macApp(true);
    await show(kept);
    const handler = (window as unknown as { webkit: { messageHandlers: { thisMac: { postMessage: (m: string) => Promise<object> } } } }).webkit.messageHandlers.thisMac;
    const real = handler.postMessage;
    handler.postMessage = async (m) => unpack(m) === "native-designer:save" ? { ok: true, skipped: 1 } : real(m);
    const get = vi.spyOn(globalThis, "fetch");
    try {
      await press("Export 2 PNGs");
      expect(host!.textContent).toContain("could not be drawn");
      expect(get).not.toHaveBeenCalled();
    } finally { get.mockRestore(); }
  });

  it("an old design is opened as before when the person says so, or when converting it fails", async () => {
    macApp(true);
    await show(plain);
    await press("Open as before");
    expect(host!.textContent).toContain("the page's own designer");
    expect(asks.some((a) => a.startsWith("native-designer:open:"))).toBe(false);
    await act(async () => root!.unmount());

    // the engine refused the conversion: the design is still its old self, and opens as it always did
    const handler = (window as unknown as { webkit: { messageHandlers: { thisMac: { postMessage: (m: string) => Promise<object> } } } }).webkit.messageHandlers.thisMac;
    const real = handler.postMessage;
    handler.postMessage = async (m: string) => (unpack(m).startsWith("native-designer:open:") ? { ok: false, error: "A drawing could not be read." } : real(m));
    await show(plain);
    await press("Convert and open");
    expect(host!.textContent).toContain("A drawing could not be read.");
    await press("Open as before");
    expect(host!.textContent).toContain("the page's own designer");
  });

  it("a design the Designer keeps opens there as it is, with no script, and one that could not open says why and can be tried again", async () => {
    macApp(true);
    const handler = (window as unknown as { webkit: { messageHandlers: { thisMac: { postMessage: (m: string) => Promise<object> } } } }).webkit.messageHandlers.thisMac;
    const real = handler.postMessage;
    let refuse = true;
    handler.postMessage = async (m: string) => (unpack(m).startsWith("native-designer:open:") && refuse ? (asks.push(unpack(m)), { ok: false, error: "The server did not answer with the design." }) : real(m));
    await show(kept);
    const first = asks.find((a) => a.startsWith("native-designer:open:"))!;
    expect(first).not.toContain('"script"');
    expect(host!.textContent).toContain("The server did not answer with the design.");
    // its own document did not open: there is no older self to fall back to
    expect(host!.textContent).not.toContain("Open as before");
    refuse = false;
    await press("Try again");
    expect(asks.filter((a) => a.startsWith("native-designer:open:"))).toHaveLength(2);
    expect(host!.textContent).not.toContain("Try again");
  });
});
