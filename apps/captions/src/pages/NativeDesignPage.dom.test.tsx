// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Design } from "@contracts/design";
import { useAuth } from "@/lib/auth";
import { getDesign, sendDesignToFinals } from "@/lib/designs";
import { downloadBlob } from "@/lib/download";
import { indexZip } from "@contracts/zip-index";
import { pageContext } from "@/lib/page-context";
import { saveDesignerBeforeMessage } from "@/lib/native-designer";
import { ShareThemeProvider } from "@/components/ShareTheme";
import { SHARE_THEME_KEY } from "@/lib/share-theme";
import { ReplyText } from "@/components/ReplyText";
import { ShownPictures } from "@/components/assistant/ShownPictures";
import DesignRoute from "./DesignPage";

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
vi.mock("@/lib/designs", async (real) => ({
  ...(await real<typeof import("@/lib/designs")>()),
  getDesign: vi.fn(async () => served),
  sendDesignToFinals: vi.fn(),
}));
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
vi.mock("@/lib/download", async (real) => ({ ...(await real<typeof import("@/lib/download")>()), downloadBlob: vi.fn() }));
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
          if (m === "native-designer:status") return { available: true, scoped: supportsScope, open: false, designId: null, dirty: false, ...answer?.(m) };
          return answer?.(unpack(m)) ?? { ok: true };
        },
      },
    },
  };
}
function exportFolder(answer?: (op: string, name: string) => object | undefined) {
  document.documentElement.dataset.macExportFolder = "1";
  const calls: { op: string; name: string; folder?: string; data?: string }[] = [];
  const handlers = (window as unknown as { webkit: { messageHandlers: Record<string, unknown> } }).webkit.messageHandlers;
  let file = "";
  handlers.exportSave = { postMessage: async (body: typeof calls[number]) => {
    calls.push(body);
    if (body.op === "open") file = body.name;
    return answer?.(body.op, file) ?? (body.op === "choose-folder" ? { folder: "chosen", path: "/Volumes/Exports" }
      : body.op === "open" ? { id: "writer" } : body.op === "close" ? { path: "/Volumes/Exports/" + file } : { ok: true });
  } };
  return calls;
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const press = async (label: string) => {
  await act(async () => void [...(dialog() ?? host!).querySelectorAll("button")].find((b) => b.textContent === label)!.click());
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
};
const choose = async (format: string) => {
  await act(async () => dialog()!.querySelector<HTMLInputElement>(`input[value="${format}"]`)!.click());
};
const download = async (label: string) => {
  await press(label);
  await press(dialog()!.textContent!.includes("Download ZIP") ? "Download ZIP" : "Download");
  if (dialog()?.textContent?.includes("Download started")) await press("Done");
};
const says = (detail: object) => act(async () => void window.dispatchEvent(new CustomEvent("mac-native-designer", { detail })));

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const show = async (design: Design, onDone?: () => void) => {
  served = design;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <MemoryRouter><DesignGate id={design.id} onDone={onDone} page={() => <p>the page's own designer</p>} /></MemoryRouter>,
  ));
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
  delete document.documentElement.dataset.macExportFolder;
  delete (window as unknown as { webkit?: unknown }).webkit;
  vi.useRealTimers();
});

describe("where a design opens", () => {
  it("shows the canvas loader from the first read through the current Mac opening, then reveals the slot", async () => {
    let loaded!: (design: Design) => void;
    vi.mocked(getDesign).mockImplementationOnce(() => new Promise<Design>((resolve) => { loaded = resolve; }));
    let opened!: (answer: object) => void;
    macApp(true, true, (ask) => ask.startsWith("native-designer:open:") ? new Promise((resolve) => { opened = resolve; }) : undefined);
    await show(kept);
    const status = () => host!.querySelector('[role="status"]');
    expect(status()?.textContent).toContain("Loading design");
    expect(status()?.querySelector("svg")).toBeTruthy();
    expect(status()?.querySelector(".editor-loader-sweep")).toBeTruthy();
    await act(async () => loaded({ ...kept, native: { ...kept.native!, size: 45_000_000 } }));
    expect(status()?.textContent).toContain(kept.name);
    expect(status()?.textContent).toContain("2 frames");
    expect(status()?.textContent).toContain("45 MB");
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(status()?.textContent).toContain("Opening design");
    expect(host!.querySelector('[data-editor-slot="open"]')).toBeNull();
    const scope = scoped.find((ask) => ask.action.startsWith("open:"))!.scope;
    const event = { type: "opening", designId: kept.id, scope };
    await says({ ...event, stage: "closing", scope: "previous" });
    expect(status()?.textContent).toContain("Opening design");
    await says({ ...event, stage: "closing" });
    expect(status()?.textContent).toContain("Finishing previous design");
    await says({ ...event, stage: "fonts", n: 3, of: 5 });
    expect(status()?.textContent).toContain("Loading font 3 of 5");
    await says({ ...event, stage: "download", scope: "previous" });
    expect(status()?.textContent).toContain("Loading font 3 of 5");
    await says({ ...event, stage: "download" });
    expect(status()?.textContent).toContain("Downloading design");
    await says({ ...event, stage: "canvas" });
    expect(status()?.textContent).toContain("Preparing canvas");
    await act(async () => opened({ ok: true }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    expect(status()).toBeNull();
    expect(host!.querySelector('[data-editor-slot="open"]')).toBeTruthy();
  });

  it("replaces the initial loader with a retry if reading the design fails", async () => {
    vi.mocked(getDesign).mockRejectedValueOnce(new Error("Could not open design"));
    await show(plain);
    expect(host!.querySelector('[role="status"]')).toBeNull();
    expect(host!.textContent).toContain("Could not open design");
    await press("Retry");
    expect(host!.textContent).toContain("the page's own designer");
  });

  it("fits linked styles together and a preview's slide alone without reopening the design", async () => {
    macApp(true);
    const href = "/design/" + kept.id;
    const frames = [1, 2].flatMap((slide) => [7, 8, 17].map((style) => ({
      id: style * 10 + slide, name: `Style ${style} — Slide ${slide}`, w: 1080, h: 1350,
    })));
    served = { ...kept, native: { ...kept.native!, frames } };
    const images = [7, 8].flatMap((style) => [1, 2].map((slide) => ({
      id: style + "-" + slide, name: `Style ${style} · ${slide} of 2${slide === 2 ? " · Video preview" : ""}.png`,
    })));
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(
      <MemoryRouter initialEntries={[href]}>
        <ShownPictures images={images} work={[{ id: "d", kind: "link", title: "Design", href, status: "done" }]} />
        <ReplyText text={`Added [Styles 7 and 8](${href})`} />
        <Routes><Route path="/design/:id" element={<DesignRoute />} /></Routes>
      </MemoryRouter>,
    ));
    const click = async (selector: string) => act(async () => host!.querySelector<HTMLElement>(selector)!.click());
    expect(host.querySelectorAll("figure img")).toHaveLength(1);
    const both = 'a[href$="?styles=7,8"]';
    await click(both);
    await click(both);
    await click('a[href$="?styles=8"]');
    await click('[aria-label="Next slide"]');
    expect(host.querySelector("figure img")?.getAttribute("src")).toBe("/api/assistant/images/8-2");
    expect(host.querySelector("a[download]")?.getAttribute("download")).toBe(images[3]!.name);
    await click("figure img");
    await click('[aria-label="Previous slide"]');
    expect(host.querySelector("figure img")?.getAttribute("src")).toBe("/api/assistant/images/8-1");
    const opens = scoped.filter((a) => a.action.startsWith("open:"));
    expect(opens).toHaveLength(1);
    expect(scoped.filter((a) => a.action.startsWith("focus:"))).toEqual(
      [[71, 81, 72, 82], [71, 81, 72, 82], [81, 82], [82]].map((ids) => ({ scope: opens[0]!.scope, action: "focus:" + JSON.stringify({ ids }) })),
    );
  });

  it("focuses a newly added style slide or version link after a live refresh without re-zooming on later saves", async () => {
    macApp(true);
    const href = "/design/" + kept.id;
    served = { ...kept, native: { ...kept.native!, at: 1700, frames: [{ id: 10, name: "Style 1 — Slide 1", w: 1080, h: 1350 }] } };
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(
      <MemoryRouter initialEntries={[href]}>
        <ReplyText text={`Updated [version 11](${href}) and rewrote [Style 11, slide 10](${href}), [Style 11 (slide 8)](${href}), and [Version 12, slide 3](${href}).`} />
        <Routes><Route path="/design/:id" element={<DesignRoute />} /></Routes>
      </MemoryRouter>,
    ));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    served = {
      ...kept,
      native: {
        ...kept.native!,
        at: 2000,
        frames: [
          { id: 10, name: "Style 1 — Slide 1", w: 1080, h: 1350 },
          { id: 118, name: "Style 11 (Slide 8)", w: 1080, h: 1350 },
          { id: 110, name: "Style 11 — Slide 10", w: 1080, h: 1350 },
          { id: 123, name: "Slide 3", section: { id: 120, name: "Version 12" }, w: 1080, h: 1350 },
        ],
      },
    };
    await act(async () => designsChanged());
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    const click = async (selector: string) => act(async () => host!.querySelector<HTMLElement>(selector)!.click());
    await click('a[href$="?styles=11&slide=10"]');
    await click('a[href$="?styles=11&slide=8"]');
    await click('a[href$="?styles=11"]');
    await click('a[href$="?styles=12&slide=3"]');
    served = { ...served, native: { ...served.native!, at: 2100 } };
    await act(async () => designsChanged());
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    const opens = scoped.filter((a) => a.action.startsWith("open:"));
    expect(opens).toHaveLength(1);
    expect(scoped.filter((a) => a.action.startsWith("focus:"))).toEqual(
      [[110], [118], [118, 110], [123]].map((ids) => ({ scope: opens[0]!.scope, action: "focus:" + JSON.stringify({ ids }) })),
    );
  });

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

  it("in a Mac app with the Designer: opened there at once without asking, rebuilt from its frames the first time, saved a moment after each change and when left", async () => {
    macApp(true);
    await show(plain);
    expect(host!.textContent).not.toContain("the page's own designer");
    expect(host!.textContent).not.toContain("Open this design in the new Designer?");
    expect(host!.textContent).not.toContain("Open as before");
    expect(host!.textContent).not.toContain("Convert a copy");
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

  it("opens an embedded DesignEditor design in the Designer unless it has a non-exporting reference frame", async () => {
    macApp(true, true, (m) => (m === "native-designer:save" ? { ok: true, at: 1900 } : undefined));
    const onDone = vi.fn();
    await show(plain, onDone);
    expect(host!.textContent).not.toContain("the page's own designer");
    expect(asks.some((a) => a.startsWith("native-designer:open:"))).toBe(true);
    await press("Done");
    expect(asks).toContain("native-designer:save");
    expect(onDone).toHaveBeenCalledOnce();
    await act(async () => root!.unmount());
    asks.length = 0;
    const frameOverlay: Design = { ...plain, pages: [{ ...plain.pages[0]!, layers: [{ id: "ref", type: "image", picture: "frame-1", x: 0, y: 0, w: 1080, h: 1350, fit: "cover", reference: true }] }] };
    await show(frameOverlay, vi.fn());
    expect(host!.textContent).toContain("the page's own designer");
    expect(asks.some((a) => a.startsWith("native-designer:open:"))).toBe(false);
  });

  it("never fetches old artwork after a failed export", async () => {
    macApp(true);
    await show(kept);
    const handler = (window as unknown as { webkit: { messageHandlers: { thisMac: { postMessage: (m: string) => Promise<object> } } } }).webkit.messageHandlers.thisMac;
    const real = handler.postMessage;
    handler.postMessage = async (m) => unpack(m) === "native-designer:save" ? { ok: true, skipped: 1 } : real(m);
    const get = vi.spyOn(globalThis, "fetch");
    try {
      await download("Export 2 PNGs");
      expect(dialog()!.textContent).toContain("could not be drawn");
      expect(get).not.toHaveBeenCalled();
    } finally { get.mockRestore(); }
  });

  it("sends unsaved changes before chat without waiting for a dirty event or drawing previews", async () => {
    macApp(true, true, (m) => m === "native-designer:status" ? { selectionExport: true }
      : m === "native-designer:save-message" ? { ok: true, picked: [42], dirty: false } : undefined);
    await show(kept);
    await says({ type: "selection", designId: kept.id, scope: scoped[0]!.scope, ids: [3] });
    await saveDesignerBeforeMessage("/design/another");
    expect(asks).not.toContain("native-designer:save-message");
    await act(async () => {
      const snapshot = await saveDesignerBeforeMessage("/design/" + kept.id + "?focus=3");
      expect(snapshot.ok).toBe(true);
      const visible = pageContext(snapshot.picked).visible;
      expect(visible).toContain("Designer node IDs 42. Saved");
      expect(visible).not.toContain("Designer node IDs 3");
    });
    expect(asks.at(-1)).toBe("native-designer:save-message");
    expect(asks).not.toContain("native-designer:save");
  });

  it("explains the formats, asks before drawing and stops the live video export", async () => {
    let finish!: (answer: object) => void;
    macApp(true, true, (m) => m === "native-designer:status" ? { videos: true, selectionExport: true }
      : m === "native-designer:export" ? new Promise((resolve) => { finish = resolve; }) : undefined);
    let cancel = true;
    const calls = exportFolder((op) => op === "choose-folder" && cancel ? { cancelled: true } : undefined);
    await show(kept);
    const scope = scoped[0]!.scope;
    const selected = Array.from({ length: 11 }, (_, i) => i + 1);
    await says({ type: "export", designId: kept.id, scope, frames: 91, videos: 19, selected, selectedVideos: 4 });
    expect(host!.textContent).not.toContain("More exports");
    await press("Export 7 PNGs and 4 MP4s");
    expect(dialog()!.textContent).toContain("11 selected slides");
    expect(dialog()!.textContent).toContain("7 PNGs and 4 MP4s");
    expect(dialog()!.textContent).toContain("11 PNGs");
    await choose("timeline");
    expect(dialog()!.textContent).toContain("12 files");
    await choose("slides");
    expect(calls).toHaveLength(0);
    await press("Choose folder…");
    expect(asks).not.toContain("native-designer:export");
    expect(calls.map((c) => c.op)).toEqual(["choose-folder"]);
    cancel = false;
    await press("Choose folder…");
    expect(dialog()!.textContent).toContain("/Volumes/Exports");
    expect(dialog()!.textContent).toContain("Preparing slides");
    await says({ type: "video", designId: kept.id, scope, n: 4, of: 4, drawn: 42, frames: 100 });
    expect(dialog()!.textContent).toContain("Drawing video 4 of 4");
    expect(dialog()!.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
    await press("Stop");
    expect(asks).toContain("native-designer:stop-export");
    await act(async () => finish({ ok: true, at: 1700, selected }));
    expect(dialog()!.textContent).toContain("Export stopped");
    await press("Done");
    expect(calls.map((c) => c.op)).toEqual(["choose-folder", "choose-folder", "release-folder"]);
  });

  it("pauses dirty autosave while choosing a folder so confirming the picker does not fail export", async () => {
    let pick!: (reply: object) => void;
    macApp(true, true, (m) => m === "native-designer:status" ? { videos: true, selectionExport: true }
      : m === "native-designer:export" ? { ok: true, at: 1700 } : undefined);
    exportFolder((op) => op === "choose-folder" ? new Promise((resolve) => { pick = resolve; }) : undefined);
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1])));
    try {
      await show(kept);
      const scope = scoped[0]!.scope;
      await says({ type: "dirty", designId: kept.id, scope, dirty: true });
      await press("Export 2 PNGs");
      await press("Choose folder…");
      await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
      expect(asks).not.toContain("native-designer:save-quick");
      await act(async () => pick({ folder: "chosen", path: "/Volumes/Exports" }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
      expect(dialog()!.textContent).toContain("Saved 2 files");
    } finally { get.mockRestore(); }
  });

  it("writes individual files to the chosen folder and links the names actually saved in the timeline", async () => {
    const mixed = { ...kept, native: { ...kept.native!, frames: [
      { id: 10, name: "Still", w: 30, h: 40 },
      { id: 11, name: "Movie", w: 30, h: 40, ms: 500, video: true as const },
    ] } };
    macApp(true, true, (m) => m === "native-designer:status" ? { videos: true, selectionExport: true }
      : m === "native-designer:export" ? { ok: true, at: 1700 } : undefined);
    const calls = exportFolder((op, name) => op === "close" && name.endsWith(".png") ? { path: "/Volumes/Exports/Still (2).png" } : undefined);
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1])));
    vi.mocked(downloadBlob).mockClear();
    try {
      await show(mixed);
      await press("Export 1 PNG and 1 MP4");
      await choose("timeline");
      expect(get).not.toHaveBeenCalled();
      await press("Choose folder…");
      expect(calls.filter((c) => c.op === "open").map((c) => [c.name, c.folder])).toEqual([
        ["Tiny-Acrobatics-carousel-01.png", "chosen"], ["Tiny-Acrobatics-carousel-02.mp4", "chosen"],
        ["Tiny-Acrobatics-carousel.otio", "chosen"],
      ]);
      const timeline = atob(calls.filter((c) => c.op === "write").at(-1)!.data!);
      expect(timeline).toContain("Still (2).png");
      expect(timeline).toContain("Tiny-Acrobatics-carousel-02.mp4");
      expect(downloadBlob).not.toHaveBeenCalled();
      expect(dialog()!.textContent).toContain("Saved 3 files");
      await press("Open in Finder");
      expect(calls.at(-1)).toEqual({ op: "show-folder", folder: "chosen" });
    } finally { get.mockRestore(); }
  });

  it("keeps a folder write failure visible and lets the user retry the posters as a ZIP", async () => {
    const slide = { ...kept, native: { ...kept.native!, frames: [
      { id: 10, name: "Still", w: 30, h: 40 },
      { id: 11, name: "Movie", w: 30, h: 40, ms: 500, video: true as const },
    ] } };
    macApp(true, true, (m) => m === "native-designer:status" ? { videos: true, selectionExport: true }
      : m === "native-designer:export-posters" ? { ok: true, at: 1700, selected: [10, 11] } : undefined);
    const calls = exportFolder((op, name) => op === "write" && name.endsWith("02.png") ? { error: "Disk full" } : undefined);
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1])));
    try {
      await show(slide);
      await press("Export 1 PNG and 1 MP4");
      await choose("posters");
      await press("Choose folder…");
      expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain("02.png");
      expect(dialog()!.textContent).toContain("01.png");
      expect(calls.at(-1)?.op).toBe("abort");
      await press("Retry");
      await act(async () => dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      await press("Choose folder…");
      expect(asks).not.toContain("native-designer:export");
      expect(asks).toContain("native-designer:export-posters");
      expect(calls.filter((c) => c.op === "open").at(-1)?.name).toBe("Tiny-Acrobatics-carousel.zip");
      expect(dialog()!.textContent).toContain("Saved 1 file");
    } finally { get.mockRestore(); }
  });

  it("exports a mixed selection in saved order while unrelated frames are still pending", async () => {
    const mixed = { ...kept, native: { ...kept.native!, frames: [
      { id: 10, name: "Other", w: 0, h: 0, ms: 500 },
      { id: 11, name: "Still", w: 30, h: 40 },
      { id: 12, name: "Movie", w: 30, h: 40, ms: 500, video: true as const },
    ] } };
    let selected: number[] | undefined = [12, 11];
    macApp(true, true, (m) => m === "native-designer:status" ? { videos: true, selectionExport: true }
      : m === "native-designer:export" ? { ok: true, at: 1700, selected } : undefined);
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1])));
    vi.mocked(downloadBlob).mockClear();
    try {
      await show(mixed);
      const summary = { type: "export", designId: mixed.id, scope: scoped[0]!.scope, frames: 3, videos: 2 };
      await says({ ...summary, selected, selectedVideos: 1 });
      await download("Export 1 PNG and 1 MP4");
      expect(get.mock.calls.map(([url]) => url)).toEqual([
        `/api/designs/${mixed.id}/native/frames/1?v=1700&selected=1`,
        `/api/designs/${mixed.id}/native/frames/2/video?v=1700`,
      ]);
      expect(downloadBlob).toHaveBeenCalledWith("Tiny-Acrobatics-carousel.zip", expect.anything());
      const zip = vi.mocked(downloadBlob).mock.calls.at(-1)![1];
      expect([...indexZip(new Uint8Array(await zip.arrayBuffer())).keys()]).toEqual([
        "Tiny-Acrobatics-carousel-01.png", "Tiny-Acrobatics-carousel-02.mp4",
      ]);
      expect(asks).not.toContain("native-designer:videos");
      await says({ ...summary, selected: [], selectedVideos: 0 });
      await press("Select a frame");
      expect(get).toHaveBeenCalledTimes(2);
      await says(summary);
      // The click landed before the next poll. The Mac's actual selection wins.
      selected = [12];
      await download("Export 1 PNG and 2 MP4s");
      expect(get).toHaveBeenCalledTimes(3);
      expect(downloadBlob).toHaveBeenLastCalledWith("Tiny-Acrobatics-carousel-01.mp4", expect.anything());
    } finally { get.mockRestore(); }
  });

  it("uses saved Sections when an older Mac counts zero frames or picks the Section itself", async () => {
    macApp(true, true, (m) => m === "native-designer:status" ? { videos: true } : undefined);
    const split = { ...kept, native: { ...kept.native!, frames: [
      { id: 2, name: "First", section: { id: 4, name: "A" }, w: 30, h: 40 },
      { id: 5, name: "Second", section: { id: 7, name: "B" }, w: 30, h: 40, video: true as const },
      { id: 6, name: "Third", section: { id: 8, name: "Inner", ancestors: [7] }, w: 30, h: 40 },
    ] } };
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1])));
    try {
      await show(split);
      const scope = scoped[0]!.scope;
      await says({ type: "export", designId: split.id, scope, frames: 0, videos: 0 });
      await download("Export 2 PNGs and 1 MP4");
      expect(get).toHaveBeenCalledTimes(3);
      get.mockClear();
      await says({ type: "selection", designId: split.id, scope, ids: [7] });
      await download("Export 1 PNG and 1 MP4");
      expect(get.mock.calls.map(([url]) => url)).toEqual([
        `/api/designs/${split.id}/native/frames/1/video?v=1700`,
        `/api/designs/${split.id}/native/frames/2?v=1700`,
      ]);
    } finally { get.mockRestore(); }
  });

  it("uses picked frame IDs on an older Mac and leaves a marquee's loose backdrop out", async () => {
    macApp(true);
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1])));
    try {
      await show({ ...kept, native: { ...kept.native!, frames: kept.native!.frames.map((f, n) => ({ ...f, id: n + 2 })) } });
      await says({ type: "selection", designId: kept.id, scope: scoped[0]!.scope, ids: [3, 42] });
      await download("Export PNG");
      expect(get.mock.calls.map(([url]) => url)).toEqual([`/api/designs/${kept.id}/native/frames/1?v=1700`]);
      await says({ type: "selection", designId: kept.id, scope: scoped[0]!.scope, ids: [] });
      expect(host!.textContent).toContain("Export 2 PNGs");
    } finally { get.mockRestore(); }
  });

  it("offers MP4 as soon as the slide contains video and downloads one movie, never its cover", async () => {
    const slide = { ...kept, native: { ...kept.native!, frames: [kept.native!.frames[0]!] } };
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
    vi.mocked(downloadBlob).mockClear();
    try {
      macApp(true, true, (action) => action === "native-designer:status" ? { videos: true } : undefined);
      await show(slide);
      const scope = scoped[0]!.scope;
      const summary = { type: "export", designId: slide.id, scope, frames: 1, videos: 1 };
      await says({ ...summary, scope: "previous" });
      expect(host!.textContent).toContain("Export PNG");
      await says(summary);
      expect(host!.textContent).toContain("Export MP4");
      await says({ ...summary, videos: 0 });
      expect(host!.textContent).toContain("Export PNG");
      await says(summary);
      const clip = { ...slide.native.frames[0]!, ms: 4000 };
      served = { ...slide, native: { ...slide.native, frames: [clip] } };
      await download("Export MP4");
      expect(dialog()!.textContent).toContain("video could not be drawn");
      await press("Done");
      expect(get).not.toHaveBeenCalled();
      served = { ...slide, native: { ...slide.native, frames: [{ ...clip, video: true }] } };
      await download("Export MP4");
      expect(get.mock.calls.map(([url]) => url)).toEqual([`/api/designs/${slide.id}/native/frames/0/video?v=1700`]);
      expect(downloadBlob).toHaveBeenCalledWith("Tiny-Acrobatics-carousel-01.mp4", expect.objectContaining({ type: "video/mp4", size: 3 }));
    } finally { get.mockRestore(); }
  });

  it("downloads the saved poster of a moving slide without requesting a movie", async () => {
    const slide = { ...kept, native: { ...kept.native!, frames: [{ ...kept.native!.frames[0]!, ms: 4000, video: true as const }] } };
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
    try {
      macApp(true, true, (m) => m === "native-designer:status" ? { videos: true, selectionExport: true }
        : m === "native-designer:save" ? { ok: true, at: 1700 } : undefined);
      await show(slide);
      await press("Export MP4");
      await choose("posters");
      await press("Download");
      expect(get.mock.calls.map(([url]) => url)).toEqual([`/api/designs/${slide.id}/native/frames/0?v=1700`]);
      expect(asks).not.toContain("native-designer:export");
      expect(asks).not.toContain("native-designer:videos");
    } finally { get.mockRestore(); }
  });

  it("exports a still when the last video was removed just before the next poll", async () => {
    const slide = { ...kept, native: { ...kept.native!, frames: [kept.native!.frames[0]!] } };
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1])));
    vi.mocked(downloadBlob).mockClear();
    try {
      macApp(true, true, (action) => action === "native-designer:status" ? { videos: true } : undefined);
      await show(slide);
      await says({ type: "export", designId: slide.id, scope: scoped[0]!.scope, frames: 1, videos: 1 });
      await download("Export MP4");
      expect(downloadBlob).toHaveBeenCalledWith("Tiny-Acrobatics-carousel-01.png", expect.objectContaining({ type: "image/png" }));
    } finally { get.mockRestore(); }
  });

  it("draws a frame that moves as a video for an export, and plays it where there is no Designer", async () => {
    const clip: Design = { ...kept, native: { ...kept.native!, frames: [kept.native!.frames[0]!, { name: "Clip", w: 1080, h: 1350, ms: 4000 }] } };
    const drawn: Design = { ...clip, native: { ...clip.native!, frames: [clip.native!.frames[0]!, { ...clip.native!.frames[1]!, video: true }] } };
    const picture = `/api/designs/${clip.id}/native/frames/0?v=1700`;
    const get = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
    try {
      // a Mac app from before videos is never asked for one: its export is the pictures
      macApp(true);
      await show(clip);
      await download("Export 2 PNGs");
      expect(asks).not.toContain("native-designer:videos");
      expect(get.mock.calls.map(([url]) => url)).toEqual([picture, `/api/designs/${clip.id}/native/frames/1?v=1700`]);
      await act(async () => root!.unmount());
      get.mockClear();

      const handler = (window as unknown as { webkit: { messageHandlers: { thisMac: { postMessage: (m: string) => Promise<object> } } } }).webkit.messageHandlers.thisMac;
      const real = handler.postMessage;
      let finish: (answer: object) => void = () => {};
      handler.postMessage = async (m) => {
        if (m === "native-designer:status") return { ...(await real(m)), videos: true };
        if (unpack(m) !== "native-designer:videos") return real(m);
        asks.push(unpack(m));
        return new Promise<object>((answer) => void (finish = answer));
      };
      await show(clip);
      await download("Export 1 PNG and 1 MP4");
      expect(asks.at(-1)).toBe("native-designer:videos");
      expect(get).not.toHaveBeenCalled();
      await says({ type: "video", designId: clip.id, n: 1, of: 1, drawn: 30, frames: 120 });
      expect(dialog()!.textContent).toContain("Drawing video 1 of 1");
      expect(dialog()!.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("25");
      served = drawn;
      await act(async () => {
        finish({ ok: true });
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
      expect(get.mock.calls.map(([url]) => url)).toEqual([picture, `/api/designs/${clip.id}/native/frames/1/video?v=1700`]);
      expect(dialog()!.textContent).not.toContain("Drawing video");
      await act(async () => root!.unmount());
    } finally { get.mockRestore(); }

    delete document.documentElement.dataset.macNativeDesigner;
    delete (window as unknown as { webkit?: unknown }).webkit;
    await show(drawn);
    expect(host!.querySelector("video")?.getAttribute("src")).toBe(`/api/designs/${clip.id}/native/frames/1/video?v=1700`);
    expect([...host!.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toEqual([picture]);
    expect(host!.textContent).toContain("Export 1 PNG and 1 MP4");
  });

  it("reloads the latest design on Try again when a design changed while opening", async () => {
    let attempts = 0;
    macApp(true, true, (m) => {
      if (!m.startsWith("native-designer:open:")) return;
      attempts += 1;
      if (attempts === 1) return { ok: false, error: "This design changed while it was opening." };
      return { ok: true, at: 2100 };
    });
    await show(plain);
    expect(host!.textContent).toContain("This design changed while it was opening.");
    expect(host!.textContent).not.toContain("Open as before");
    served = { ...plain, updatedAt: 99, pages: [{ ...plain.pages[0]!, layers: [{ id: "l1", type: "text", text: "Updated headline", font: "Inter", size: 96, color: "#ffffff", align: "left", x: 90, y: 480, w: 900, h: 120 }] }] };
    await press("Try again");
    const lastOpen = asks.filter((a) => a.startsWith("native-designer:open:")).at(-1)!;
    expect(lastOpen).toContain("Updated headline");
    expect(scoped.filter((m) => m.action.startsWith("open:")).at(-1)?.expected).toBe(99);
    expect(host!.textContent).not.toContain("Try again");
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
    expect(host!.querySelector('[role="status"]')).toBeNull();
    expect(host!.textContent).not.toContain("Open as before");
    refuse = false;
    await press("Try again");
    expect(asks.filter((a) => a.startsWith("native-designer:open:"))).toHaveLength(2);
    expect(host!.textContent).not.toContain("Try again");
  });

  it("sends slides directly to Finals from the export dialog and hides the button on timeline format or without Finals permission", async () => {
    const clip: Design = {
      ...kept,
      native: {
        ...kept.native!,
        frames: [
          { id: 10, name: "Cover", w: 1080, h: 1350 },
          { id: 11, name: "Clip", w: 1080, h: 1350, ms: 4000, video: true },
        ],
      },
    };
    vi.mocked(sendDesignToFinals).mockReset();
    vi.mocked(sendDesignToFinals).mockResolvedValueOnce({
      ok: true,
      pieceId: "pce_carousel1",
      label: clip.name,
      kind: "carousel",
      libraryId: "lib_1",
      slides: 2,
      waiting: 0,
      linked: true,
      href: "/finals/pce_carousel1",
    });

    macApp(true, true, (action) => (action === "native-designer:status" ? { videos: true, selectionExport: true } : undefined));
    await show(clip);
    await press("Export 1 PNG and 1 MP4");
    expect(dialog()!.textContent).toContain("Send to Finals");

    // Timeline (.otio) format cannot be sent to Finals directly
    await choose("timeline");
    expect(dialog()!.textContent).not.toContain("Send to Finals");

    await choose("posters");
    await press("Send to Finals");
    expect(sendDesignToFinals).toHaveBeenCalledWith(
      clip.id,
      { frames: undefined, posters: true, at: 1700 },
      expect.any(AbortSignal),
    );
    expect(dialog()!.textContent).toContain("Sent to Finals");
    expect(dialog()!.textContent).toContain("2 slides in Finals · linked to Workshop");
    expect(dialog()!.querySelector('a[href="/finals/pce_carousel1"]')?.textContent).toContain("Open in Finals");
    await press("Done");

    // Without Finals/Media permission, Send to Finals is hidden
    await act(async () => useAuth.setState({ required: true, me: { username: "tinyacrobatics", role: "user", cloud: false, off: ["media"] } }));
    await press("Export 1 PNG and 1 MP4");
    expect(dialog()!.textContent).not.toContain("Send to Finals");
  });
});
