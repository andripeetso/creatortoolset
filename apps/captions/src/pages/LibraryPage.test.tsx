// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Media Library page in a DOM, with a test plug-in that adds facets to it: the page reads them from webPlugins
// (library-slots.ts), so the plug-in's facet groups must show once the library has loaded. Also: an empty library is its
// own page with the first-run question, Finals is never shown here, A-roll / B-roll narrow the grid, a clip being prepared says so. The server calls
// are stubbed.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../plugins.gen", () => ({
  webPlugins: [
    {
      id: "tiny",
      library: {
        facets: [
          { key: "tiny", label: "Tiny Facet", values: [{ value: "on", label: "Tiny on" }], scope: "both" },
          { key: "libonly", label: "Library Only Facet", values: [{ value: "x", label: "Library x" }], scope: "library" },
          { key: "finalsonly", label: "Finals Only Facet", values: [{ value: "f", label: "Finals f" }], scope: "finals" },
        ],
      },
    },
  ],
}));

type Card = { id: string; title: string; kind: string; state: string; thumbUrl?: string; roll?: "a" | "b"; blur?: "yes" | "no"; tags: string[]; aiTags: string[] };
const clip = (id: string, more: Partial<Card> = {}): Card => ({ id, title: `Tiny Acrobatics ${id}`, kind: "video", state: "ready", tags: [], aiTags: [], ...more });
const server = vi.hoisted(() => ({
  madeWait: null as Promise<void> | null, // holds What's made's read open while set
  retried: [] as string[],
  items: [] as unknown[],
  trash: [] as unknown[],
  folders: [] as unknown[],
  /** the plug-in sources this library offers (its Source picker) */
  sources: [] as { id: string; label: string }[],
  watch: { allowed: true, folders: [] as unknown[], missing: 0 } as unknown,
  scans: 0,
  /** what the page asked the listing for, and the folder changes it sent */
  asked: [] as Record<string, unknown>[],
  changed: [] as unknown[][],
  searched: [] as string[],
  /** clips in a folder: only an unfiled listing leaves them out */
  filed: new Set<string>(),
  /** the library's settings as the server has them, and the changes the page sent */
  settings: {} as Record<string, unknown>,
  patched: [] as unknown[],
  /** saves and uploads, in the order they were sent */
  sent: [] as string[],
  trashed: [] as string[],
  uploaded: [] as string[],
  /** the library is someone else's, given to look at */
  readOnly: false,
  faceBlur: false, // the Face Blur plug-in on, and this person may keep files as filmed
  restored: undefined as (Card & { versionId: string; photoPath: string }) | undefined,
  gate: undefined as Promise<void> | undefined,
  /** a test holds every upload until it lets go */
  uploading: undefined as Promise<void> | undefined,
  listing: undefined as Promise<void> | undefined,
  foldersWait: undefined as Promise<void> | undefined,
  preparing: 0,
  /** redo asks: the kind, the clips ("all" = the library) and whether it was only a count */
  redone: [] as { kinds: string[]; ids: string[] | "all"; count: boolean }[],
  retriedClips: [] as string[][],
  /** clips per page of the listing (0: all on one page); the cursor is the index the next page starts at */
  pageSize: 0,
  /** Select all's read of the remaining pages waits for this while set */
  holdAll: undefined as Promise<void> | undefined,
}));

vi.mock("@/lib/library", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/library")>()),
  listLibraries: async () => [
    { id: "lib_tiny", name: "Tiny", storage: "local", settings: { describe: true, embed: false, setupAt: "2026-11-01T00:00:00.000Z", ...server.settings }, ...(server.readOnly ? { readOnly: true } : {}), ...(server.faceBlur ? { mayKeepAsFilmed: true } : {}) },
  ],
  // Default folders makes the six folders (api/library/organize.ts)
  uploadFile: async (_: string, f: File) => {
    server.sent.push(`upload ${f.name}`);
    server.uploaded.push(f.name);
    await server.uploading;
    return { assetId: "new" };
  },
  setAssetBlur: async (_: string, id: string, blur: string) => {
    server.sent.push(`blur ${id} ${blur}`);
    if (server.restored) return { blur, versionId: server.restored.versionId, card: server.restored };
    return { blur };
  },
  updateLibrary: async (_: string, patch: { settings: Record<string, unknown> }) => {
    server.patched.push(patch);
    server.sent.push("save");
    Object.assign(server.settings, patch.settings);
    if (patch.settings.organize === "default" || patch.settings.organize === "ai")
      server.folders = ["A-roll", "B-roll", "Music", "Sound effects", "Graphics", "Examples"].map((name, i) => ({
        id: `col_${i}`,
        name,
        parentId: null,
        kind: i < 2 ? "smart" : "manual",
        count: 0,
        createdBy: "admin",
      }));
    return { id: "lib_tiny", name: "Tiny", storage: "local", settings: { describe: true, embed: false, setupAt: "2026-11-01T00:00:00.000Z", ...server.settings } };
  },
  // the stand-in narrows by roll the way the server does (api/library/query.ts): the page asks, it does not filter
  listAssets: async (_: string, q: { trashed?: boolean; roll?: "a" | "b"; kind?: string[]; unfiled?: boolean; cursor?: string }) => {
    server.asked.push(q);
    const items = ((q.trashed ? server.trash : server.items) as Card[]).filter((x) =>
      (!q.kind || q.kind.includes(x.kind)) && (!q.roll || x.roll === q.roll) && !(q.unfiled && server.filed.has(x.id)));
    if (server.listing) await server.listing;
    if (!server.pageSize) return { items, next: null };
    const at = Number(q.cursor ?? 0);
    const end = at + server.pageSize;
    return { items: items.slice(at, end), next: end < items.length ? String(end) : undefined };
  },
  // Select all reads the rest of the view through the stand-in above, page by page
  listAllAssets: async (lib: string, q: { cursor?: string }) => {
    await server.holdAll; // a test holds Select all mid-read
    const { listAssets } = await import("@/lib/library");
    const all: Card[] = [];
    for (let cursor = q.cursor; cursor; ) {
      const page = (await listAssets(lib, { ...q, cursor })) as { items: Card[]; next?: string };
      all.push(...page.items);
      cursor = page.next;
    }
    return all;
  },
  searchLibrary: async (_: string, q: string) => {
    server.searched.push(q);
    return { hits: server.items.map((asset) => ({ asset })), meaningGettingReady: false };
  },
  fileClips: async (lib: string, ids: string[], action: { add?: string; remove?: string; roll?: string }) => {
    server.changed.push([lib, ids, action]);
    await server.gate;
    const changed = ids.filter((id) => !action.add || action.remove || !server.filed.has(id));
    return { changed: changed.length, undo: changed.length ? "saved-filing" : undefined };
  },
  undoFiling: async (lib: string, token: string) => void server.changed.push(["undo", lib, token]),
  listCollections: async () => (await server.foldersWait, server.folders),
  createCollection: async (_: string, input: object) => {
    const made = { id: "new_folder", kind: "manual", parentId: null, ...input };
    server.changed.push(["create", input]);
    await server.gate;
    server.folders.push(made);
    return made;
  },
  listSources: async () => server.sources,
  getWatch: async () => server.watch,
  scanWatchNow: async () => {
    server.scans++;
    return { added: 2, settling: 1 };
  },
  getProgress: async () => ({ done: 0, left: server.preparing, clips: server.preparing, seconds: 0, waiting: [] }),
  getLibraryStorage: async () => ({ kind: "local", keysSet: false, serverBucket: false, locked: true, days: [] }),
  listTags: async () => [{ tag: "beach", count: 2 }],
  listPlaces: async () => [],
  renameCollection: async (_: string, id: string, name: string) => void server.changed.push(["rename", id, name]),
  orderCollections: async (_: string, ids: string[]) => {
    server.changed.push(["order", ids]);
    if (ids.length === 1) await server.gate;
    server.folders = (server.folders as { id: string }[]).map((f) => ({ ...f, tab: ids.includes(f.id) || undefined }));
  },
  folderBlur: async (_: string, id: string, blur: string | null) => void server.changed.push(["blur", id, blur]),
  deleteCollection: async (_: string, id: string) => {
    server.changed.push(["delete", id]);
    return { ok: true };
  },
  setTrashed: async (_: string, id: string) => {
    server.trashed.push(id);
    server.items = (server.items as Card[]).filter((x) => x.id !== id);
  },
  getAsset: async (_: string, id: string) => server.restored ? new Promise(() => {}) : { jobs: [], ...(server.items as Card[]).find((x) => x.id === id) },
  checkUpload: async () => ({ maybe: false }),
  redoMany: async (_: string, kinds: string[], assetIds?: string[], count?: boolean) => {
    server.redone.push({ kinds, ids: assetIds ?? "all", count: !!count });
    return { clips: server.items.length };
  },
  getEstimate: async () => ({ clips: 1, minutes: 0, seconds: 0, steps: [{ step: "describe", route: "provider", usd: 0, seconds: 1, measured: false }] }),
  getStatus: async () => ({ clips: 3, unreadable: 0, stages: [{ kind: "transcribe", done: 2, failed: 1, open: 0, of: 3 }] }),
  getMade: async () => (await server.madeWait, [{ kind: "transcribe", have: 2, missing: 1, queued: 0, failed: 1, cost: "free", broll: 1 }]),
  retryFailed: async (_: string, kind: string) => {
    server.retried.push(kind);
    return { files: 1 };
  },
  retryClips: async (_: string, ids: string[]) => {
    server.retriedClips.push(ids);
    return { clips: ids.length, ids };
  },
}));

vi.mock("./library/face-blur", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./library/face-blur")>()),
  faceBlurOn: () => server.faceBlur,
}));

vi.mock("./library/api", () => ({
  tabCounts: async () => {
    const items = server.items as Card[];
    return { a: items.filter((x) => x.roll === "a").length, b: items.filter((x) => x.roll === "b").length, image: items.filter((x) => x.kind === "image").length, video: items.filter((x) => x.kind === "video").length, audio: items.filter((x) => x.kind === "audio").length };
  },
  setFolderRule: async (_: string, id: string, rule: string | null) => void server.changed.push(["rule", id, rule]),
  restoreFolder: async (_: string, id: string) => {
    server.changed.push(["restore", id]);
    return { id };
  },
}));

const { default: LibraryPage } = await import("./LibraryPage");
const { resetImportQueue, useImportQueue } = await import("@/lib/import-queue");
const { undoLatest } = await import("@/lib/undo");
const { useAuth } = await import("@/lib/auth");

let root: Root | null = null;
beforeEach(() => {
  useAuth.setState({ kind: "mac" });
  server.items = [clip("one")];
  server.trash = [];
  server.folders = [];
  server.sources = [];
  server.watch = { allowed: true, folders: [], missing: 0 };
  server.settings = {};
  server.patched = [];
  server.sent = [];
  server.asked = [];
  server.changed = [];
  server.searched = [];
  server.filed = new Set();
  server.trashed = [];
  server.uploaded = [];
  server.readOnly = false;
  server.faceBlur = false;
  server.restored = undefined;
  server.gate = undefined;
  server.uploading = undefined;
  server.listing = undefined;
  server.preparing = 0;
  server.redone = [];
  server.retriedClips = [];
  server.pageSize = 0;
  server.holdAll = undefined;
  server.scans = 0;
  server.retried = [];
  server.madeWait = null;
  server.foldersWait = undefined;
  localStorage.clear();
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}", { status: 404, headers: { "content-type": "application/json" } })));
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  root = null;
  resetImportQueue(); // the queue is the app's: it outlives the page, so each test starts with none
  vi.unstubAllGlobals();
});

/** The address the page is at, for the tests to read. */
function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.search}</output>;
}
const where = () => document.querySelector('[data-testid="where"]')?.textContent ?? "";
const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));
// every add asks its one sheet (./library/ImportChoices.tsx): Add takes what it starts from
const pressAdd = async () => {
  await settle();
  const add = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Add") as HTMLElement | undefined;
  expect(add).toBeTruthy();
  await act(async () => add!.click());
  await settle();
};

/** Renders the page and waits for its first effects (the library load) to settle. */
async function mount(at = "/library"): Promise<HTMLElement> {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={[at]}>
        <LibraryPage />
        <Where />
      </MemoryRouter>,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return host;
}

describe("Media Library page with a plug-in facet", () => {
  beforeEach(() => {
    server.sources = [{ id: "tiny-footage", label: "Tiny footage" }];
  });

  it("draws the plug-in facet groups it is scoped to, and not the Finals-only one", async () => {
    const host = await mount();
    expect(host.querySelector('[role="group"][aria-label="Tiny Facet"]')).not.toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Library Only Facet"]')).not.toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Finals Only Facet"]')).toBeNull();
    expect(host.textContent).toContain("Tiny on");
  });

  it("a picked plug-in value toggles on its button", async () => {
    const host = await mount();
    const on = [...host.querySelectorAll("button")].find((b) => b.textContent === "Tiny on")!;
    expect(on.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      on.click();
    });
    expect(on.getAttribute("aria-pressed")).toBe("true");
  });
});

const buttons = (host: HTMLElement) => [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
// the row's More (…) menu: Library settings and the Trash
const more = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button[aria-label^="More"]');
const openMore = async (host: HTMLElement) => {
  await act(async () => more(host)!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })));
};
const moreItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((x) => x.textContent?.includes(text));

describe("Media Library page", () => {
  // replaced (CEO 11-19, Andri): the empty Library is one drop box, nothing else on the page (no toolbar until the first clip)
  // replaced (Andri 13:00 sign-off: C1, a small box with a drawing, Drop media here and a Choose files button)
  it("an empty library is one drop box: no toolbar, Drop media here, and Choose files opens the file window", async () => {
    server.items = [];
    const host = await mount();
    expect(host.querySelector('[role="searchbox"]')).toBeNull();
    expect(more(host)).toBeNull();
    expect(buttons(host)).not.toContain("Add files");
    expect(buttons(host)).not.toContain("New folder");
    expect(host.querySelector('[aria-label^="Sort by"]')).toBeNull();
    expect(host.textContent).toContain("Drop media here");
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const click = vi.spyOn(input, "click").mockImplementation(() => {});
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Choose files")!.click());
    expect(click).toHaveBeenCalledTimes(1);
  });

  // CEO 11-19 library-menu (Andri: "a button to check the source folder for new media")
  it("Look for new files is in the ⋯ menu after Library status: it reads the folders now and says what it found", async () => {
    const host = await mount();
    await openMore(host);
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((x) => x.textContent?.trim() ?? "");
    expect(items.findIndex((t) => t.includes("Look for new files"))).toBeGreaterThan(items.findIndex((t) => t.includes("Library status")));
    await act(async () => moreItem("Look for new files")!.click());
    await settle();
    expect(server.scans).toBe(1);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Added 2 · 1 coming in");
  });

  it("Library status opens over the library: the files, and What's made with each kind's state and Retry; Esc closes it and the library stays", async () => {
    localStorage.setItem("library:view", "status"); // a view kept from before Status was a dialog opens as Folders
    const host = await mount();
    // the status button's dot: a kind failed
    expect(host.querySelector('[aria-label="Library status: Failed"]')).not.toBeNull();
    await openMore(host);
    await act(async () => moreItem("Library status")!.click());
    await settle();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect([...dialog.querySelectorAll("h2")].map((h) => h.textContent)).toEqual(["Library status", "Files", "What's made"]);
    expect(dialog.textContent).toContain("1 file failed · 2 of 4 made");
    await act(async () => [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click());
    expect(server.retried).toEqual(["transcribe"]);
    // Include B-roll, the one switch here (the New files switches are Settings'): off and on again saves the library's choice
    const broll = () => dialog.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Include B-roll"]')!;
    expect(dialog.querySelectorAll('[role="switch"]')).toHaveLength(1);
    expect(broll().getAttribute("aria-checked")).toBe("true");
    // the setting saved and the list still being read again: the switch holds the new value, never flips back
    let release = () => {};
    server.madeWait = new Promise((r) => (release = r));
    await act(async () => broll().click());
    expect(server.patched.at(-1)).toEqual({ settings: { transcribeBroll: false } });
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(broll().getAttribute("aria-checked")).toBe("false");
    server.madeWait = null;
    release();
    await settle();
    expect(broll().getAttribute("aria-checked")).toBe("false");
    await act(async () => broll().click());
    expect(server.patched.at(-1)).toEqual({ settings: { transcribeBroll: true } });
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).not.toContain("What's made");
  });

  it("an empty library given to look at says No clips yet, with no drop box", async () => {
    server.items = [];
    server.readOnly = true;
    const host = await mount();
    expect(host.textContent).toContain("No clips yet");
    expect(host.textContent).not.toContain("Drop media here");
  });

  it("an owner whose library was never set up is asked to set it up; a set-up library is not", async () => {
    server.settings = { setupAt: undefined }; // the fixture's library has no setupAt
    await mount();
    expect(document.body.textContent).toContain("Let's set up the Media Library");
    await act(async () => root!.unmount());
    root = null;
    server.settings = {};
    await mount();
    expect(document.body.textContent).not.toContain("Let's set up the Media Library");
  });

  // replaced (CEO 11-19 import-flow): a drop asks nothing first (no "Add N files?", no sort question: setup chose them)
  it("a drop asks its one sheet, and once Add is pressed the file is sent", async () => {
    server.items = [];
    const host = await mount();
    const files = [new File(["x"], "tiny-0.mp4", { type: "video/mp4" })];
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files, items: [], types: ["Files"] } });
    await act(async () => {
      host.firstElementChild!.dispatchEvent(drop);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
    expect(server.uploaded).toEqual([]);
    await pressAdd();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(server.uploaded).toEqual(["tiny-0.mp4"]);
  });

  it("dropping an audio file skips the add sheet and sends it right away", async () => {
    server.items = [];
    const host = await mount();
    const files = [new File(["x"], "voice.wav", { type: "audio/wav" })];
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files, items: [], types: ["Files"] } });
    await act(async () => {
      host.firstElementChild!.dispatchEvent(drop);
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(server.uploaded).toEqual(["voice.wav"]);
  });

  it("a footage folder with no clips yet says so, not the first screen", async () => {
    server.items = [];
    server.watch = { allowed: true, folders: [{ path: "/Users/tiny/Movies/Trip", mode: "reference", addedBy: "admin", found: true, imported: 0, files: 0, adding: 0 }], missing: 0 };
    const host = await mount();
    expect(host.textContent).toContain("No clips");
    expect(buttons(host)).not.toContain("Choose a folder");
  });

  it("the settings button says so when a footage folder is not found (its drive unplugged)", async () => {
    server.watch = { allowed: true, folders: [{ path: "/Volumes/Card/Trip", mode: "reference", addedBy: "admin", found: false, imported: 3, files: 0, adding: 0 }], missing: 3 };
    const host = await mount();
    expect(more(host)?.getAttribute("aria-label")).toContain("not found");
  });

  it("Library settings holds the owner sections in the §3.1 order (omits Hosted media on This Mac, includes it on a server)", async () => {
    const open = async (host: HTMLElement) => {
      await openMore(host);
      await act(async () => moreItem("Library settings")!.click());
      await act(async () => new Promise((r) => setTimeout(r, 0)));
    };
    const sheet = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
    const mac = await mount();
    await open(mac);
    const macOrder = ["Folders", "Organization", "Proxy workflow", "Analysis", "Models"].map((t) => sheet().indexOf(t));
    expect(macOrder.every((i) => i >= 0)).toBe(true);
    expect(macOrder).toEqual([...macOrder].sort((a, b) => a - b));
    expect(sheet()).not.toContain("Hosted media");
    expect(sheet()).not.toContain("How should imported media behave?"); // the import rule decides (BA PRD R1)
    expect(sheet()).not.toContain("OpenAI key");
    act(() => root?.unmount());
    document.body.innerHTML = "";
    useAuth.setState({ kind: "server" });
    const srv = await mount();
    await open(srv);
    const order = ["Folders", "Organization", "Proxy workflow", "Hosted media", "Analysis", "Models"].map((t) => sheet().indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    act(() => root?.unmount());
    document.body.innerHTML = "";
    server.watch = { allowed: false, folders: [], missing: 0 };
    const hosted = await mount();
    await open(hosted);
    expect(sheet()).toContain("Organization");
    expect(sheet()).toContain("Search by meaning"); // What's made: one New files switch per kind
  });

  it("the Folders and List views show the folders and no tabs", async () => {
    server.folders = [
      { id: "col_a", name: "A-roll", parentId: null, kind: "smart", query: { roll: "a" }, createdBy: "admin" },
      { id: "col_b", name: "B-roll", parentId: null, kind: "smart", query: { roll: "b" }, createdBy: "admin" },
    ];
    const host = await mount();
    expect(host.querySelector('nav[aria-label="Library tabs"]')).toBeNull();
    expect(host.querySelector('a[href="/library?f=col_b"]')).not.toBeNull();
  });

  it("a clip being prepared says so until its picture comes, with no amber", async () => {
    server.items = [clip("new", { state: "processing" }), clip("half", { state: "processing", thumbUrl: "/thumb.jpg" })];
    const host = await mount();
    const [fresh, pictured] = [...host.querySelectorAll('button[data-state="processing"]')];
    expect(fresh.textContent).toContain("Preparing");
    expect(pictured.querySelector("img")).not.toBeNull();
    expect(pictured.textContent).not.toContain("Preparing");
    expect(host.innerHTML).not.toMatch(/amber/);
  });

  it("a failed clip says why and a missing one says so", async () => {
    server.items = [clip("bad", { state: "failed" }), clip("away", { state: "missing" })];
    const host = await mount();
    expect(host.textContent).toContain("Could not read the file");
    expect(host.textContent).toContain("File not found");
  });
});

describe("Media Library folders", () => {
  const folders = [
    { id: "col_t", name: "Trip", parentId: null, kind: "manual", count: 1, covers: ["/api/library/media/v1/thumb"], createdBy: "admin" },
    { id: "col_b", name: "Beach", parentId: "col_t", kind: "manual", count: 0, createdBy: "admin" },
    { id: "col_s", name: "Apples", parentId: null, kind: "smart", query: { q: "apples" }, createdBy: "admin" },
  ];
  const link = (host: HTMLElement, name: string) => [...host.querySelectorAll("a")].find((a) => a.textContent?.includes(name));
  /** a page item dropped on an element, as the browser hands it over */
  const drop = (el: Element, id: string) => {
    const e = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: ["application/x-ct-media-item"], getData: (t: string) => (t === "application/x-ct-media-item" ? id : ""), files: [] } });
    el.dispatchEvent(e);
  };

  it("targets the open roll itself when adding a video on its tab", async () => {
    server.folders = [{ id: "col_a", name: "A-roll", parentId: null, kind: "smart", query: { roll: "a" } }];
    const host = await mount("/library?f=col_a");
    const input = host.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
    Object.defineProperty(input, "files", { value: [new File(["x"], "clip.mov")] });
    await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
    await pressAdd();
    expect(useImportQueue.getState().items[0]?.folderId).toBe("col_a");
  });

  it("a folder opens from the address with the trail back up, in the Gallery too (it was never made a tab); a clip dropped on one moves there", async () => {
    server.folders = folders;
    localStorage.setItem("library:view", "gallery");
    const nested = await mount("/library?f=col_b");
    expect(nested.querySelector('nav[aria-label="Folder"]')?.textContent).toBe("TinyTripBeach");
    expect(nested.querySelector('[data-tab="col_t"]')).toBeNull();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const inGallery = await mount("/library?f=col_t");
    expect(inGallery.querySelector('nav[aria-label="Folder"]')?.textContent).toBe("TinyTrip");
    expect(link(inGallery, "Beach")).toBeDefined();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    localStorage.setItem("library:view", "folders"); // the trail says where, the folders inside are cards
    const host = await mount("/library?f=col_t");
    expect(host.querySelector('nav[aria-label="Folder"]')?.textContent).toBe("TinyTrip");
    expect(link(host, "Beach")).toBeDefined();
    expect(link(host, "Apples")).toBeUndefined();
    expect(server.asked.at(-1)).toMatchObject({ collectionId: "col_t" });
    await act(async () => drop(link(host, "Beach")!, "one"));
    expect(server.changed).toEqual([["lib_tiny", ["one"], { add: "col_b", remove: "col_t" }]]);
  });

  it("a saved search takes no drops; opened, it runs its search (what is said too) and has no New folder", async () => {
    server.folders = folders;
    const top = await mount();
    await act(async () => drop(link(top, "Apples")!, "one"));
    expect(server.changed).toEqual([]);
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const inside = await mount("/library?f=col_s");
    expect(inside.querySelector('nav[aria-label="Folder"]')?.textContent).toBe("TinyApples");
    expect(server.searched).toEqual(["apples"]);
    expect(inside.textContent).toContain("Tiny Acrobatics one");
    expect(buttons(inside)).not.toContain("New folder");
  });

  it("the Trash opens from the address, under its own trail, with no folders", async () => {
    server.folders = folders;
    server.trash = [clip("gone")];
    const host = await mount("/library?trash=1");
    expect(host.querySelector('nav[aria-label="Folder"]')?.textContent).toBe("TinyTrash");
    expect(link(host, "Trip")).toBeUndefined();
    expect(host.textContent).toContain("Tiny Acrobatics gone");
    expect(server.asked.at(-1)).toMatchObject({ trashed: true });
  });
});

describe("Media Library picks, menu, keys, link and drop", () => {
  const cards = (host: HTMLElement) => [...host.querySelector("main")!.querySelectorAll<HTMLElement>("[data-keep-picked]")];
  const click = (el: Element, o: MouseEventInit = {}) => act(async () => void el.querySelector("button[data-state]")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...o })));
  const key = (k: string, o: KeyboardEventInit = {}, target: EventTarget = window) =>
    act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...o })));
  const bar = () => document.querySelector('[role="toolbar"][aria-label="Selected clips"]');
  beforeEach(() => {
    server.items = [clip("one"), clip("two"), clip("three")];
  });

  it("⌘-click picks a clip without opening it, Shift-click picks the run, and the bar says how many", async () => {
    const host = await mount();
    const [one, , three] = cards(host);
    await click(one, { metaKey: true });
    expect(where()).toBe("");
    expect(one.dataset.picked).toBe("true");
    await click(three, { shiftKey: true });
    expect(cards(host).map((c) => !!c.dataset.picked)).toEqual([true, true, true]);
    expect(bar()?.textContent).toContain("3 selected");
    await click(one, { metaKey: true });
    expect(bar()?.textContent).toContain("2 selected");
  });

  it("the bar's Trash moves every picked clip to the trash and takes them off the page", async () => {
    const host = await mount();
    const [one, two] = cards(host);
    await click(one, { metaKey: true });
    await click(two, { metaKey: true });
    await act(async () => (bar()!.querySelector('[aria-label="Move to trash"]') as HTMLButtonElement).click());
    await settle();
    expect(server.trashed.sort()).toEqual(["one", "two"]);
    expect(host.textContent).not.toContain("Tiny Acrobatics one");
    expect(host.textContent).toContain("Tiny Acrobatics three");
    expect(bar()).toBeNull();
  });

  it("⌘A picks every clip shown, but not while typing in the search", async () => {
    const host = await mount();
    await key("a", { metaKey: true }, host.querySelector('[role="searchbox"]')!);
    expect(bar()).toBeNull();
    await key("a", { metaKey: true });
    expect(bar()?.textContent).toContain("3 selected");
  });

  it("reopens the gallery and later pages from this account's saved lists while the server refreshes", async () => {
    const previous = useAuth.getState().me;
    useAuth.setState({ me: { username: "tinygallery", role: "admin", off: [], cloud: false } });
    vi.stubGlobal("IntersectionObserver", undefined); // advance the end marker by hand
    localStorage.setItem("library:view", "gallery");
    server.pageSize = 2;
    const more = async (host: HTMLElement) => {
      const button = [...host.querySelectorAll("button")].find((b) => b.textContent === "Load more")!;
      await act(async () => button.click());
      await settle();
    };
    try {
      const first = await mount();
      expect(server.asked[0]).toMatchObject({ limit: 200 });
      await more(first);
      expect(server.asked.at(-1)).toMatchObject({ limit: 200, cursor: "2" });
      expect(cards(first)).toHaveLength(3);

      let release!: () => void;
      server.listing = new Promise((r) => (release = r));
      server.items = [clip("one"), clip("two"), clip("updated")];
      const reopened = await mount();
      expect(cards(reopened)).toHaveLength(2);
      await more(reopened);
      expect(cards(reopened)[2]?.textContent).toContain("Tiny Acrobatics three");
      await act(async () => release());
      await settle();
      expect(cards(reopened)).toHaveLength(3);
      expect(cards(reopened)[2]?.textContent).toContain("Tiny Acrobatics updated");
    } finally {
      act(() => void useAuth.setState({ me: previous }));
    }
  });

  it("⌘A also picks the clips on pages not loaded yet, each once", async () => {
    server.items = ["one", "two", "three", "four", "five"].map((id) => clip(id));
    server.pageSize = 2;
    const host = await mount();
    expect(cards(host)).toHaveLength(2);
    await key("a", { metaKey: true });
    await settle();
    expect(bar()?.textContent).toContain("5 selected");
    expect(cards(host).map((c) => !!c.dataset.picked)).toEqual([true, true, true, true, true]);
  });

  it("Escape while Select all reads the other pages: the pages load, nothing is picked", async () => {
    server.items = ["one", "two", "three", "four", "five"].map((id) => clip(id));
    server.pageSize = 2;
    let answer!: () => void;
    server.holdAll = new Promise((r) => (answer = r));
    const host = await mount();
    await click(cards(host)[0]!, { metaKey: true });
    await key("a", { metaKey: true });
    expect(bar()?.textContent).toContain("Selecting");
    await key("Escape");
    answer();
    await settle();
    expect(cards(host)).toHaveLength(5);
    expect(bar()).toBeNull();
  });

  it("Escape clears the picks first, then the search", async () => {
    const host = await mount();
    const search = host.querySelector<HTMLInputElement>('[role="searchbox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "beach");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(cards(host)[0], { metaKey: true });
    await key("Escape");
    expect(bar()).toBeNull();
    expect(search.value).toBe("beach");
    await key("Escape");
    expect(search.value).toBe("");
  });

  it("a plain click opens the clip and puts it in the address; the address opens it too", async () => {
    const host = await mount();
    await click(cards(host)[1]);
    expect(where()).toBe("?clip=two");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    await mount("/library?clip=three");
    await settle();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Tiny Acrobatics three");
  });

  it("labels the available copy in the clip menu and in a mixed selection", async () => {
    server.items = [{ ...clip("one"), versionId: "one-v", proxyOnly: true }, clip("two")];
    const host = await mount();
    await click(cards(host)[0], { metaKey: true });
    expect(bar()?.textContent).toContain("Download proxy");
    await click(cards(host)[1], { metaKey: true });
    expect(bar()?.textContent).toContain("Download with proxies");
    await act(async () => void cards(host)[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Download with proxies");
  });

  it("right-click offers the clip's moves", async () => {
    const host = await mount();
    await act(async () => void cards(host)[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    const menu = document.querySelector('[role="menu"]')?.textContent ?? "";
    for (const item of ["Open", "Share…", "Download", "Copy link", "Add tag", "Move to trash"]) expect(menu).toContain(item);
  });

  const menuOf = async (host: HTMLElement, i: number) => {
    await act(async () => void cards(host)[i].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    return [...document.querySelectorAll('[role="menuitem"]')].find((x) => x.textContent === "Blur faces") as HTMLElement | undefined;
  };

  it("opens the restored blur from a search result even before the detail arrives", async () => {
    server.faceBlur = true;
    server.folders = [{ id: "col_s", name: "Apples", parentId: null, kind: "smart", query: { q: "apples" }, createdBy: "admin" }];
    const original = { ...clip("one", { kind: "image", blur: "no", thumbUrl: "/clear.jpg" }), versionId: "v1", photoPath: "/Volumes/footage/clear.jpg" };
    server.items = [original];
    server.restored = { ...original, versionId: "v2", blur: "yes", photoPath: "/Volumes/footage/blurred.jpg", thumbUrl: "/blurred.jpg" };
    const states = { [original.photoPath]: "here", [server.restored.photoPath]: "here" };
    const access = vi.fn(async () => ({ states }));
    const mac = window as unknown as { webkit?: unknown };
    mac.webkit = { messageHandlers: { mediaAccess: { postMessage: access }, thisMac: { postMessage: async () => ({ versions: {} }) } } };
    const d = document.documentElement.dataset;
    Object.assign(d, { macLocalFiles: "3", macDevice: "dev_mine", macPlaces: "1" });
    try {
      const host = await mount("/library?f=col_s");
      expect(server.searched).toContain("apples");
      const item = await menuOf(host, 0);
      await act(async () => item!.click());
      await click(cards(host)[0]);
      const { localMediaUrl } = await import("@/lib/local-files");
      expect(document.querySelector('[aria-label="Show on the whole screen"] img')?.getAttribute("src")).toBe(localMediaUrl(server.restored.photoPath));
      expect(access).not.toHaveBeenCalledWith({ placesState: { paths: [original.photoPath] } });
    } finally {
      delete mac.webkit;
      for (const key of ["macDevice", "macPlaces", "macLocalFiles"]) delete d[key];
    }
  });

  it("right-click on a clip kept as filmed offers Blur faces where Face Blur is on, which queues its blur; any other clip has none", async () => {
    server.items = [clip("one", { blur: "no" }), clip("two")];
    // no Face Blur plug-in: nothing blurs, so nothing offers it
    expect(await menuOf(await mount(), 0)).toBeUndefined();
    act(() => root?.unmount());
    document.body.innerHTML = "";
    server.faceBlur = true; // set back after each test
    const host = await mount();
    expect(await menuOf(host, 1)).toBeUndefined();
    await key("Escape");
    const item = await menuOf(host, 0);
    expect(item).toBeDefined();
    await act(async () => item!.click());
    expect(server.sent).toContain("blur one yes");
  });

  it("asks the server for the order picked, kept on this device", async () => {
    localStorage.setItem("library:sort", "longest");
    await mount();
    expect(server.asked.at(-1)).toMatchObject({ sort: "longest" });
  });

  // Andri 13:00 sign-off C4: Sort by is a dropdown after View, which way is its own ↓/↑ button
  it("sorts by Date filmed, newest first, until another is picked; Sort by keeps the way, the order button turns it", async () => {
    localStorage.removeItem("library:sort");
    const host = await mount();
    expect(server.asked.at(-1)).toMatchObject({ sort: "filmed" });
    const by = host.querySelector<HTMLButtonElement>('[aria-label^="Sort by"]')!;
    expect(by.getAttribute("aria-label")).toBe("Sort by Date filmed");
    expect(host.querySelector('button[aria-label="Newest first"]')).not.toBeNull();
    await act(async () => by.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })));
    // replaced (CEO 11-19 list columns: the list's Size and Kind headers sort, so Sort by has them too)
    expect([...document.querySelectorAll('[role="menuitem"]')].map((x) => x.textContent?.trim())).toEqual(["Date filmed", "Date added", "Name", "Length", "Size", "Kind"]);
    await act(async () => moreItem("Name")!.click());
    await settle();
    expect(server.asked.at(-1)).toMatchObject({ sort: "name" });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="A → Z"]')!.click());
    await settle();
    expect(server.asked.at(-1)).toMatchObject({ sort: "name-za" });
    expect(host.querySelector('button[aria-label="Z → A"]')).not.toBeNull();
    expect(localStorage.getItem("library:sort")).toBe("name-za");
  });

  // replaced (CEO 11-19 import-flow): files go side by side, not one after another; one line counts them, with Cancel all
  it("a drop's files are on their way at the same time, with one line counting them until they are in", async () => {
    server.settings = { organize: "own" };
    const host = await mount();
    let letGo = () => {};
    server.uploading = new Promise((r) => (letGo = r));
    const files = ["Tiny one.mp4", "Tiny two.mp4"].map((n) => new File(["x"], n, { type: "video/mp4" }));
    const e = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files, items: files.map(() => ({ webkitGetAsEntry: () => ({ isFile: true, isDirectory: false }) })) } });
    await act(async () => void host.querySelector("main")!.dispatchEvent(e));
    await pressAdd();
    await settle();
    await settle();
    expect(server.uploaded).toEqual(["Tiny one.mp4", "Tiny two.mp4"]); // both on their way; neither waits for the other
    expect(host.querySelectorAll("[data-placeholder]").length).toBe(2);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Adding 2 clips · 0 done");
    expect(host.textContent).toContain("Cancel all");
    letGo();
    await settle();
    await settle();
    expect(host.textContent).not.toContain("Adding 2 clips");
    // their clips are not on this page (the library filed them in a folder): the list read again, their cards go
    expect(host.querySelectorAll("[data-placeholder]").length).toBe(0);
  });

  it("shows Finishing and only lets Cancel remaining stop files that can still be stopped", async () => {
    const host = await mount();
    await act(async () => useImportQueue.setState({
      items: ["one.mov", "two.mov"].map((name, key) => ({
        key, file: new File(["x"], name), libraryId: "lib_tiny", mac: true, sent: 0,
        status: "uploading", inPlace: true, finishing: key === 0,
      })),
    }));
    expect(host.textContent).toContain("Finishing");
    expect(host.querySelector('[aria-label="Cancel one.mov"]')).toBeNull();
    expect(host.querySelector('[aria-label="Cancel two.mov"]')).toBeTruthy();
    const cancel = [...host.querySelectorAll("button")].find((b) => b.textContent === "Cancel remaining");
    await act(async () => cancel!.click());
    expect(host.textContent).not.toContain("Cancel remaining");
    expect(host.textContent).not.toContain("Cancel all");
    expect(useImportQueue.getState().items.map((u) => u.status)).toEqual(["uploading", "cancelled"]);
  });

  it("keeps the gallery clickable and hands a batch to processing in one refresh without a live notice", async () => {
    localStorage.setItem("library:view", "gallery");
    const host = await mount();
    const input = host.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
    let finish!: () => void;
    server.uploading = new Promise((r) => (finish = r));
    const files = Array.from({ length: 12 }, (_, i) => new File(["x"], i ? `photo-${i}.jpg` : "video.mov"));
    Object.defineProperty(input, "files", { value: files });
    await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
    await pressAdd();
    expect(document.body.style.pointerEvents).not.toBe("none");
    expect(host.querySelectorAll("[data-placeholder]")).toHaveLength(files.length);
    await click(cards(host)[0]!, { metaKey: true });
    expect(bar()?.textContent).toContain("1 selected");
    const before = server.asked.length;
    server.preparing = files.length;
    server.items.unshift(clip("new"));
    await act(async () => finish());
    await settle();
    expect(server.asked).toHaveLength(before + 1);
    expect(host.textContent).toContain("Preparing 12 clips");
    expect(host.querySelector("[data-placeholder]")).toBeNull();
    expect(host.textContent).toContain("Tiny Acrobatics new");
    expect(bar()?.textContent).toContain("1 selected");
  });

  it("keeps Added visible and offers Retry when the read after a batch fails", async () => {
    const previous = useAuth.getState().me;
    useAuth.setState({ me: { username: "tiny", role: "admin", off: [], cloud: false } });
    try {
      const host = await mount();
      const input = host.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
      let release!: () => void;
      server.listing = new Promise((r) => (release = r));
      const add = () => input.dispatchEvent(new Event("change", { bubbles: true }));
      Object.defineProperty(input, "files", { value: [new File(["x"], "one.jpg")], configurable: true });
      await act(async () => void add());
      const before = server.asked.length;
      let reject!: (error: Error) => void;
      server.listing = new Promise((_, fail) => (reject = fail));
      Object.defineProperty(input, "files", { value: [new File(["x"], "two.jpg")] });
      await act(async () => void add());
      await act(async () => release());
      expect(server.asked.length).toBe(before + 1);
      await act(async () => reject(new Error("Library unavailable")));
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not refresh the library");
      expect(host.querySelector('[data-placeholder="added"]')).toBeTruthy();
      server.listing = undefined;
      server.items.unshift(clip("new"));
      await act(async () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
      expect(host.textContent).toContain("Tiny Acrobatics new");
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.querySelector("[data-placeholder]")).toBeNull();
    } finally {
      server.listing = undefined;
      act(() => void useAuth.setState({ me: previous }));
    }
  });

  it("refreshes the current folder when the last upload finishes during an older read", async () => {
    const previous = useAuth.getState().me;
    useAuth.setState({ me: { username: "tiny", role: "admin", off: [], cloud: false } });
    try {
      server.folders = [{ id: "col_a", name: "Trip", kind: "manual", parentId: null, count: 3 }];
      const host = await mount();
      let finish!: () => void;
      server.uploading = new Promise((r) => (finish = r));
      const input = host.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
      Object.defineProperty(input, "files", { value: [new File(["x"], "pic.jpg")] });
      await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
      expect(server.uploaded).toEqual(["pic.jpg"]);
      let release!: () => void;
      server.listing = new Promise((r) => (release = r));
      const trip = [...host.querySelectorAll("a")].find((a) => a.textContent?.includes("Trip"));
      await act(async () => trip!.click());
      expect(server.asked.at(-1)).toMatchObject({ collectionId: "col_a" });
      server.items = [clip("latest")];
      await act(async () => finish());
      await act(async () => release());
      await settle();
      expect(server.asked.slice(-2)).toMatchObject([{ collectionId: "col_a" }, { collectionId: "col_a" }]);
      expect(host.textContent).toContain("Tiny Acrobatics latest");
    } finally {
      act(() => void useAuth.setState({ me: previous }));
    }
  });

  it("under the Gallery's Videos tab a dropped video has its card while it goes in, a photo dropped with it has none there", async () => {
    server.settings = { organize: "own" };
    localStorage.setItem("library:view", "gallery");
    server.items = [clip("one")];
    const host = await mount();
    await act(async () => host.querySelector<HTMLElement>('[data-tab="videos"]')!.click());
    server.uploading = new Promise(() => {});
    const files = [new File(["x"], "Tiny one.mp4", { type: "video/mp4" }), new File(["x"], "Tiny pic.jpg", { type: "image/jpeg" })];
    const e = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files, items: files.map(() => ({ webkitGetAsEntry: () => ({ isFile: true, isDirectory: false }) })) } });
    await act(async () => void host.querySelector("main")!.dispatchEvent(e));
    await pressAdd();
    await settle();
    await settle();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Adding 2 clips");
    expect(host.querySelectorAll("[data-placeholder]").length).toBe(1);
    expect(host.querySelector("[data-placeholder]")?.textContent).toContain("Tiny one.mp4");
  });

  // CEO 11-19 import-queue: the import is the app's, not the page's
  it("leaving the Library and coming back keeps the drop going: its cards, the count and Cancel all", async () => {
    server.settings = { organize: "own" };
    const host = await mount();
    let letGo = () => {};
    server.uploading = new Promise((r) => (letGo = r));
    const files = ["Tiny one.mp4", "Tiny two.mp4", "Tiny three.mp4"].map((n) => new File(["x"], n, { type: "video/mp4" }));
    const e = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files, items: files.map(() => ({ webkitGetAsEntry: () => ({ isFile: true, isDirectory: false }) })) } });
    await act(async () => void host.querySelector("main")!.dispatchEvent(e));
    await pressAdd();
    await settle();
    expect(host.querySelectorAll("[data-placeholder]").length).toBe(3);
    // another tool: the page goes away, the files don't
    act(() => root!.unmount());
    document.body.innerHTML = "";
    const back = await mount();
    await settle();
    expect(back.querySelectorAll("[data-placeholder]").length).toBe(3);
    expect(back.querySelector('[role="status"]')?.textContent).toContain("Adding 3 clips · 0 done");
    await act(async () => back.querySelector<HTMLButtonElement>('[aria-label="Cancel Tiny two.mp4"]')!.click());
    expect(back.querySelectorAll("[data-placeholder]")).toHaveLength(2);
    expect(back.textContent).toContain("Adding 2 clips");
    await act(async () => void [...back.querySelectorAll("button")].find((b) => b.textContent === "Cancel all")!.click());
    expect(back.querySelectorAll("[data-placeholder]").length).toBe(0);
    expect(back.textContent).not.toContain("Adding 3 clips");
    letGo();
  });
});

describe("Media Library layout, tabs, instant moves and menus", () => {
  const folders = [
    { id: "col_a", name: "A-roll", parentId: null, kind: "smart", query: { roll: "a" }, createdBy: "admin" },
    { id: "col_b", name: "B-roll", parentId: null, kind: "smart", query: { roll: "b" }, createdBy: "admin" },
    { id: "col_m", name: "Music", parentId: null, kind: "manual", count: 0, createdBy: "admin" },
  ];
  const tab = (host: HTMLElement, id: string) => host.querySelector(`[data-tab="${id}"]`) as HTMLElement | null;
  /** a folder's card under the tabs */
  const card = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLElement>("a")].find((a) => a.textContent?.includes(name));
  const expand = async (host: HTMLElement, group = "Folders") => {
    const button = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((b) => b.textContent?.startsWith(group));
    expect(button).toBeDefined();
    if (button!.getAttribute("aria-expanded") === "false") await act(async () => button!.click());
  };
  const dropOn = (el: Element, id: string) => {
    const e = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: ["application/x-ct-media-item"], getData: (t: string) => (t === "application/x-ct-media-item" ? id : ""), files: [] } });
    el.dispatchEvent(e);
  };
  const rightClick = (el: Element) => {
    const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 });
    el.dispatchEvent(e);
    return e;
  };
  const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((x) => x.textContent?.includes(text));

  it("keeps the chosen preset when the week, month and year all start on January 1", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date(2024, 0, 2, 12));
    const host = await mount();
    const pill = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("aside button")].find(b => b.textContent === label)!;
    const row = () => host.querySelector('[role="group"][aria-label="Filters"]');
    const labels = ["This week", "This month", "This year"];
    for (const label of labels) {
      await act(async () => pill(label).click());
      expect(row()?.textContent).toContain(label);
      for (const other of labels) expect(pill(other).getAttribute("aria-pressed")).toBe(String(other === label));
    }
    await act(async () => pill("This year").click());
    expect(row()).toBeNull();
  });

  it("names what the sidebar narrows to above the list, each with its X, and Clear lets go of all", async () => {
    const host = await mount();
    const pill = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("aside button")].find((b) => b.textContent === text)!;
    const row = () => host.querySelector('[role="group"][aria-label="Filters"]');
    expect(row()).toBeNull();
    await act(async () => pill("Vertical").click());
    await act(async () => pill("This year").click());
    expect(row()!.textContent).toContain("Vertical");
    expect(row()!.textContent).toContain("This year");
    await act(async () => row()!.querySelector<HTMLButtonElement>('[aria-label="Remove Vertical"]')!.click());
    expect(pill("Vertical").getAttribute("aria-pressed")).toBe("false");
    await act(async () => [...row()!.querySelectorAll("button")].find((b) => b.textContent === "Clear")!.click());
    expect(row()).toBeNull();
  });

  it("All, Videos and Photos hide from their right-click menu and come back from Tab settings", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = folders;
    server.items = [clip("talk", { roll: "a" }), clip("pic", { kind: "image" })];
    const host = await mount();
    // the open tab hidden: it goes, and the next tab still shown opens
    await act(async () => void rightClick(tab(host, "all")!));
    await act(async () => menuItem("Hide tab")!.click());
    await settle();
    expect(tab(host, "all")).toBeNull();
    expect(where()).toBe("?f=col_a");
    for (const id of ["videos", "photos"]) {
      await act(async () => void rightClick(tab(host, id)!));
      await act(async () => menuItem("Hide tab")!.click());
      expect(tab(host, id)).toBeNull();
    }
    // a tab's own menu has the row's items too: New tab, and Tab settings where the hidden ones come back
    await act(async () => void rightClick(tab(host, "b")!));
    expect(menuItem("New tab")).toBeDefined();
    await act(async () => menuItem("Tab settings")!.click());
    const photos = document.querySelector<HTMLElement>('[role="switch"][aria-label="Photos"]')!;
    expect(photos.getAttribute("aria-checked")).toBe("false");
    await act(async () => photos.click());
    expect(tab(host, "photos")).not.toBeNull();
    expect(tab(host, "videos")).toBeNull();
  });

  it("with All hidden the library opens on the first tab still shown", async () => {
    localStorage.setItem("library:view", "gallery");
    localStorage.setItem("ct.library.hiddenTabs.lib_tiny", JSON.stringify(["all"]));
    server.folders = folders;
    const host = await mount();
    await settle();
    expect(tab(host, "all")).toBeNull();
    expect(where()).toBe("?f=col_a");
  });

  it("a kind picked on a Gallery tab goes with the tabs when the view changes", async () => {
    localStorage.setItem("library:view", "gallery");
    const host = await mount();
    await act(async () => tab(host, "videos")!.click());
    expect(server.asked.at(-1)).toMatchObject({ kind: ["video"] });
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "View")!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="List"]')!.click());
    expect(server.asked.at(-1)?.kind).toBeUndefined();
  });

  it("Gallery shows filed footage and keeps manual folders, smart folders and shoots separate", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = [
      ...folders,
      { id: "used", name: "12 Nov", parentId: null, kind: "manual", count: 1, shoot: true },
      { id: "empty", name: "9 Nov", parentId: null, kind: "manual", count: 0, shoot: true },
      { id: "rule", name: "Outdoors", parentId: null, kind: "manual", rule: "Filmed outside", count: 1 },
    ];
    server.items = [clip("take"), clip("pic", { kind: "image" }), clip("song", { kind: "audio" })];
    server.filed.add("take");
    server.filed.add("pic");
    const host = await mount();
    expect(server.asked.at(-1)?.unfiled).toBeUndefined();
    expect(host.textContent).toContain("All clips");
    expect(host.textContent).toContain("Tiny Acrobatics take");
    expect(card(host, "Music")).toBeUndefined();
    await expand(host);
    expect(card(host, "Music")).toBeDefined(); // an empty folder made by hand
    expect(card(host, "Outdoors")).toBeUndefined();
    await expand(host, "Smart folders");
    expect(card(host, "Outdoors")).toBeDefined();
    expect(card(host, "A-roll")).toBeUndefined(); // already a tab
    await expand(host, "Shoots");
    expect(card(host, "12 Nov")).toBeDefined();
    expect(card(host, "9 Nov")).toBeUndefined();
    for (const [id, name] of [["videos", "take"], ["photos", "pic"], ["audio", "song"]]) {
      await act(async () => tab(host, id)!.click());
      expect(server.asked.at(-1)?.unfiled).toBeUndefined();
      expect(host.textContent).toContain(`Tiny Acrobatics ${name}`);
      expect(card(host, "12 Nov")).toBeUndefined();
      expect(host.textContent).not.toContain("Shoots");
    }
    await act(async () => tab(host, "all")!.click());
    await act(async () => void rightClick(tab(host, "a")!));
    await act(async () => menuItem("Hide tab")!.click());
    await expand(host, "Smart folders");
    expect(card(host, "A-roll")).toBeDefined();
  });

  it.each(["folders", "list"])("%s skips collapsed shoots and builds move choices only for the open menu", async (view) => {
    localStorage.setItem("library:view", view);
    server.folders = [folders[2], ...Array.from({ length: 499 }, (_, i) => ({
      id: "shoot" + i, name: "Shoot " + i, kind: "manual", parentId: null, count: 1, shoot: true,
    }))];
    const options = vi.spyOn(await import("./library/folders"), "folderMoveOptions");
    try {
      const host = await mount();
      expect(host.textContent).not.toContain("Shoot 498");
      expect(options).not.toHaveBeenCalled();
      await act(async () => void rightClick(card(host, "Music")!));
      expect(menuItem("Move to")).toBeDefined();
      expect(options).toHaveBeenCalledTimes(1);
    } finally {
      options.mockRestore();
    }
  });

  it.each(["folders", "list"])("%s separates folders and unfiled clips with and without subfolders", async (view) => {
    localStorage.setItem("library:view", view);
    server.folders = folders;
    server.items = [clip("loose"), clip("filed")];
    server.filed.add("filed");
    const host = await mount();
    expect(server.asked.at(-1)?.unfiled).toBe(true);
    const text = host.textContent!;
    expect(text).toContain("Unfiled clips");
    expect(text.indexOf("Music")).toBeLessThan(text.indexOf("Unfiled clips"));
    expect(text.indexOf("Unfiled clips")).toBeLessThan(text.indexOf("Tiny Acrobatics loose"));
    expect(text).not.toContain("Tiny Acrobatics filed");
    await act(async () => card(host, "Music")!.click());
    expect(host.textContent).not.toContain("Unfiled clips");
  });

  it("turns on B-roll and opens there next time without creating any folders or trapping All", async () => {
    localStorage.setItem("library:view", "gallery");
    server.items = [clip("talk", { roll: "a" }), clip("cutaway", { roll: "b" })];
    const host = await mount();
    expect(tab(host, "b")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Tab settings"]')!.click());
    const toggle = document.querySelector<HTMLElement>('[role="switch"][aria-label="B-roll"]')!;
    await act(async () => toggle.click());
    expect(tab(host, "b")?.textContent).toBe("B-roll1");
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    const select = document.querySelector<HTMLSelectElement>('[role="dialog"] select')!;
    await act(async () => {
      select.value = "b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    act(() => root?.unmount());
    document.body.innerHTML = "";
    const next = await mount();
    await settle();
    expect(tab(next, "b")?.getAttribute("aria-current")).toBe("page");
    expect(next.textContent).toContain("Tiny Acrobatics cutaway");
    expect(next.textContent).not.toContain("Tiny Acrobatics talk");
    await act(async () => tab(next, "all")!.click());
    expect(next.textContent).toContain("Tiny Acrobatics talk");
    expect(server.changed).toEqual([]);
  });

  it("a preferred opening tab does not override a link to a folder", async () => {
    localStorage.setItem("library:view", "gallery");
    localStorage.setItem("ct.library.firstTab.lib_tiny", JSON.stringify(["b"]));
    server.folders = folders;
    const host = await mount("/library?f=col_m");
    expect(where()).toBe("?f=col_m");
    expect(host.querySelector('nav[aria-label="Folder"]')?.textContent).toContain("Music");
  });

  it("Tab settings finds existing folders and lets the owner pin a custom rule from New tab", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = [...folders, { id: "other", name: "Other", kind: "manual", parentId: null }];
    const host = await mount();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Tab settings"]')!.click());
    const type = async (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type(document.querySelector<HTMLInputElement>('[aria-label="Find a folder"]')!, "mus");
    expect(document.querySelector('[role="switch"][aria-label="Music"]')).not.toBeNull();
    expect(document.querySelector('[role="switch"][aria-label="Other"]')).toBeNull();
    const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === label)!;
    await act(async () => button("New tab").click());
    await type(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, "Demos");
    await act(async () => document.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
    expect(button("Create").disabled).toBe(true);
    await type(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!, "A complete demonstration");
    let finish!: () => void;
    server.gate = new Promise((resolve) => (finish = resolve));
    await act(async () => button("Create").click());
    expect(button("Cancel").disabled).toBe(true);
    await act(async () => {
      button("Cancel").click();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(button("Create").disabled).toBe(true);
    await act(async () => finish());
    await settle();
    expect(server.changed).toEqual([["create", { name: "Demos", rule: "A complete demonstration", tab: true }]]);
    expect(tab(host, "new_folder")?.textContent).toBe("Demos");
  });

  it("keeps the active media filter and distinguishes it from a newly pinned folder of the same name", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = [{ id: "custom", name: "Videos", parentId: null, kind: "manual", count: 1 }];
    server.items = [clip("first"), clip("second")];
    const host = await mount();
    await act(async () => tab(host, "videos")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Tab settings"]')!.click());
    const toggles = document.querySelectorAll<HTMLElement>('[role="switch"][aria-label="Videos"]');
    await act(async () => toggles[toggles.length - 1]!.click());
    expect(tab(host, "videos")?.textContent).toBe("All videos2");
    expect(tab(host, "videos")?.getAttribute("aria-current")).toBe("page");
    expect(tab(host, "custom")?.textContent).toBe("Videos1");
    await act(async () => tab(host, "custom")!.click());
    expect(server.asked.at(-1)?.collectionId).toBe("custom");
    await act(async () => tab(host, "videos")!.click());
    expect(server.asked.at(-1)?.kind).toEqual(["video"]);
    expect(server.asked.at(-1)?.collectionId).toBeUndefined();
  });

  it("saves fast pin changes in order and keeps the latest selection visible while saving", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = [...folders, { id: "other", name: "Other", parentId: null, kind: "manual" }];
    const host = await mount();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Tab settings"]')!.click());
    let finish!: () => void;
    server.gate = new Promise((resolve) => (finish = resolve));
    for (const name of ["Music", "Other"]) {
      await act(async () => document.querySelector<HTMLElement>(`[role="switch"][aria-label="${name}"]`)!.click());
    }
    expect(server.changed).toEqual([["order", ["col_m"]]]);
    expect(tab(host, "other")).not.toBeNull();
    await act(async () => finish());
    await settle();
    expect(server.changed.at(-1)).toEqual(["order", ["col_m", "other"]]);
    expect(tab(host, "other")).not.toBeNull();
    expect(tab(host, "col_m")).not.toBeNull();
  });

  it("keeps a newly created tab pinned when another tab is toggled before folders finish reloading", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = [...folders];
    const host = await mount();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Tab settings"]')!.click());
    const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === label)!;
    await act(async () => button("New tab").click());
    const name = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Demos");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    let finishReload!: () => void;
    server.foldersWait = new Promise((resolve) => (finishReload = resolve));
    await act(async () => button("Create").click());
    await settle();
    expect(tab(host, "new_folder")?.textContent).toBe("Demos");
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Tab settings"]')!.click());
    await act(async () => document.querySelector<HTMLElement>('[role="switch"][aria-label="Music"]')!.click());
    expect(server.changed.at(-1)).toEqual(["order", ["new_folder", "col_m"]]);
    server.foldersWait = undefined;
    await act(async () => finishReload());
    await settle();
    expect(tab(host, "new_folder")).not.toBeNull();
    expect(tab(host, "col_m")).not.toBeNull();
  });

  it("queues a fresh grid read after Undo when a pre-undo read is still in flight", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = [
      { id: "col_src", name: "Source", parentId: null, kind: "manual", tab: true },
      { id: "col_dst", name: "Dest", parentId: null, kind: "manual", tab: true },
    ];
    server.items = [clip("one"), clip("two")];
    const host = await mount("/library?f=col_src");
    let finishStaleRead!: () => void;
    server.listing = new Promise((resolve) => (finishStaleRead = resolve));
    server.items = [clip("two")];
    await act(async () => dropOn(tab(host, "col_dst")!, "one"));
    await settle();
    // Undo runs while the post-move read (which does not include "one") is still in flight.
    server.items = [clip("one"), clip("two")];
    server.listing = undefined;
    await act(async () => void undoLatest());
    await settle();
    await act(async () => finishStaleRead());
    await settle();
    expect(host.textContent).toContain("Tiny Acrobatics one");
  });

  it("someone who may only look hides a folder's tab in their own browser: nothing is sent, and Tab settings brings it back", async () => {
    localStorage.setItem("library:view", "gallery");
    server.readOnly = true;
    server.folders = [...folders, { id: "col_p", name: "Holiday", parentId: null, kind: "manual", count: 1, kinds: { image: 1 }, tab: true, createdBy: "admin" }];
    const host = await mount();
    await act(async () => void rightClick(tab(host, "col_p")!));
    await act(async () => menuItem("Hide tab")!.click());
    expect(tab(host, "col_p")).toBeNull();
    await expand(host);
    expect(card(host, "Holiday")).toBeDefined();
    expect(server.changed).toEqual([]);
    await act(async () => void rightClick(tab(host, "all")!));
    await act(async () => menuItem("Tab settings")!.click());
    await act(async () => document.querySelector<HTMLElement>('[role="switch"][aria-label="Holiday"]')!.click());
    expect(tab(host, "col_p")).not.toBeNull();
    expect(server.changed).toEqual([]);
  });

  it("a folder is a tab only when it was made one: it then has no card and no trail, Hide tab makes it a card again, and Tab settings makes a card a tab", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = [
      ...folders,
      { id: "col_p", name: "Holiday", parentId: null, kind: "manual", count: 1, kinds: { image: 1 }, tab: true, createdBy: "admin" },
      { id: "col_v", name: "Takes", parentId: null, kind: "manual", count: 2, kinds: { video: 2 }, createdBy: "admin" },
    ];
    const host = await mount("/library?f=col_p");
    expect(tab(host, "col_p")?.getAttribute("aria-current")).toBe("page");
    expect(tab(host, "col_v")).toBeNull();
    expect(host.querySelector('nav[aria-label="Folder"]')).toBeNull(); // its tab says where
    await act(async () => tab(host, "all")!.click());
    await expand(host);
    expect(card(host, "Takes")).toBeDefined();
    expect([...host.querySelectorAll<HTMLElement>("main a")].some((a) => a.textContent?.includes("Holiday"))).toBe(false); // it has its tab
    await act(async () => void rightClick(tab(host, "col_p")!));
    await act(async () => menuItem("Hide tab")!.click());
    expect(tab(host, "col_p")).toBeNull();
    expect(card(host, "Holiday")).toBeDefined();
    expect(server.changed).toContainEqual(["order", []]);
    await act(async () => void rightClick(tab(host, "all")!));
    await act(async () => menuItem("Tab settings")!.click());
    await act(async () => document.querySelector<HTMLElement>('[role="switch"][aria-label="Takes"]')!.click());
    expect(tab(host, "col_v")).not.toBeNull();
    expect(server.changed.at(-1)).toEqual(["order", ["col_v"]]);
  });

  it("adding a clip to a folder from All keeps it visible and Undo removes the membership", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = folders;
    server.items = [clip("one"), clip("two")];
    const host = await mount();
    let answer!: () => void;
    server.gate = new Promise((r) => (answer = r));
    await expand(host);
    await act(async () => dropOn(card(host, "Music")!, "one"));
    expect(host.textContent).toContain("Tiny Acrobatics one");
    await act(async () => answer());
    await act(async () => void undoLatest());
    await settle();
    expect(server.changed).toEqual([
      ["lib_tiny", ["one"], { add: "col_m" }],
      ["undo", "lib_tiny", "saved-filing"],
    ]);
  });

  it("Undo in All never removes a clip that was already in the destination", async () => {
    localStorage.setItem("library:view", "gallery");
    server.items = [clip("one"), clip("two")];
    server.filed.add("one");
    server.folders = folders;
    const host = await mount();
    await expand(host);
    await act(async () => dropOn(card(host, "Music")!, "one,two"));
    await act(async () => void undoLatest());
    expect(server.changed).toEqual([
      ["lib_tiny", ["one", "two"], { add: "col_m" }],
      ["undo", "lib_tiny", "saved-filing"],
    ]);
  });

  it.each([true, false])("files and undoes a roll without making folders (saved roll folder: %s)", async (saved) => {
    localStorage.setItem("library:view", "gallery");
    localStorage.setItem("ct.library.rollTabs.lib_tiny", JSON.stringify(["b"]));
    server.folders = saved ? folders : [];
    server.items = [clip("talk", { roll: "a" }), clip("pic", { kind: "image" })];
    const host = await mount();
    await act(async () => dropOn(tab(host, "b")!, "pic"));
    expect(server.changed).toEqual([]);
    await act(async () => dropOn(tab(host, "b")!, "talk"));
    await settle();
    expect(server.changed).toEqual([["lib_tiny", ["talk"], { roll: "b" }]]);
    await act(async () => void undoLatest());
    await settle();
    expect(server.changed.at(-1)).toEqual(["undo", "lib_tiny", "saved-filing"]);
    expect(server.folders).toHaveLength(saved ? folders.length : 0);
  });

  it("Folder settings saves only the rows that changed", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = folders;
    const host = await mount();
    await expand(host);
    await act(async () => void rightClick(card(host, "Music")!));
    await act(async () => menuItem("Folder settings")!.click());
    const name = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    expect(name.value).toBe("Music");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Songs");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Save")!.click());
    await settle();
    expect(server.changed).toContainEqual(["rename", "col_m", "Songs"]);
    expect(server.changed.some((c) => (c as unknown[])[0] === "rule")).toBe(false);
  });

  it("an open folder has a Folder settings button, and a smart folder says its criteria and turns off on Save", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = folders.map((f) => (f.id === "col_m" ? { ...f, rule: "Songs with singing" } : f));
    const host = await mount("/library?f=col_m");
    expect(host.textContent).toContain("Smart folder · Songs with singing");
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Folder settings")!.click());
    expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!.value).toBe("Songs with singing");
    // unticking Smart folder and saving clears the rule so AI-filed clips leave the folder
    const auto = [...document.querySelectorAll<HTMLLabelElement>('[role="dialog"] label')].find((l) => l.textContent?.includes("Smart folder"))!;
    await act(async () => auto.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
    expect(document.querySelector('[role="dialog"] textarea')).toBeNull();
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Save")!.click());
    await settle();
    expect(server.changed).toContainEqual(["rule", "col_m", null]);
  });

  it("Folder settings shows the criteria only once Smart folder is checked, and saves it", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = folders;
    const host = await mount();
    await expand(host);
    await act(async () => void rightClick(card(host, "Music")!));
    await act(async () => menuItem("Folder settings")!.click());
    expect(document.querySelector('[role="dialog"] textarea')).toBeNull();
    const auto = [...document.querySelectorAll<HTMLLabelElement>('[role="dialog"] label')].find((l) => l.textContent?.includes("Smart folder"))!;
    await act(async () => auto.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
    const area = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
    expect(area).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Acoustic songs");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Save")!.click());
    await settle();
    expect(server.changed).toContainEqual(["rule", "col_m", "Acoustic songs"]);
  });

  it("Folder settings turns Blur faces off for a folder directly without a second confirmation", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = folders;
    server.faceBlur = true;
    const confirmSpy = vi.fn(() => false);
    window.confirm = confirmSpy;
    const host = await mount();
    await expand(host);
    await act(async () => void rightClick(card(host, "Music")!));
    await act(async () => menuItem("Folder settings")!.click());
    const blur = [...document.querySelectorAll<HTMLLabelElement>('[role="dialog"] label')].find((l) => l.textContent?.includes("Blur faces"))!;
    await act(async () => blur.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Save")!.click());
    await settle();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(server.changed).toContainEqual(["blur", "col_m", "no"]);
    (window as { confirm?: unknown }).confirm = undefined;
  });

  it("a folder's card menu in the Gallery deletes it at once and Undo brings it back", async () => {
    localStorage.setItem("library:view", "gallery");
    server.folders = folders;
    const host = await mount();
    await expand(host);
    await act(async () => void rightClick(card(host, "Music")!));
    expect(menuItem("Rename")).toBeDefined();
    expect(menuItem("Folder settings")).toBeDefined();
    await act(async () => menuItem("Delete folder")!.click());
    expect(card(host, "Music")).toBeUndefined();
    await settle();
    expect(server.changed).toContainEqual(["delete", "col_m"]);
    await act(async () => void undoLatest());
    await expand(host);
    expect(card(host, "Music")).toBeDefined();
    await settle();
    expect(server.changed).toContainEqual(["restore", "col_m"]);
  });

  it("a library given to look at has no Add files, New folder, Trash, page menu or drops", async () => {
    localStorage.setItem("library:view", "gallery"); // the tabs are the Gallery's
    server.readOnly = true;
    server.folders = folders;
    const host = await mount();
    expect(buttons(host)).not.toContain("Add files");
    expect(buttons(host)).not.toContain("New folder");
    if (more(host)) await openMore(host);
    expect(moreItem("Trash")).toBeUndefined();
    expect(host.querySelector("[data-space-menu]")).toBeNull();
    await expand(host);
    await act(async () => dropOn(card(host, "Music")!, "one"));
    expect(server.changed).toEqual([]);
  });
});

describe("Media Library redo: the ⋯ menu and the selection bar", () => {
  const all = ["Descriptions", "Shot descriptions", "Transcripts", "Search data"];
  const click = (el: Element, o: MouseEventInit = {}) => act(async () => void el.querySelector("button[data-state]")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...o })));
  const bar = () => document.querySelector('[role="toolbar"][aria-label="Selected clips"]')!;
  const pointerOpen = (el: Element) => act(async () => void el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })));
  // the in-app dialog is not mounted here, so confirmDialog falls back to window.confirm: answered, and asked, by hand
  let answer = true;
  const asked: string[] = [];
  beforeEach(() => {
    server.items = [clip("one"), clip("two")];
    server.settings = { describe: true, look: true, embed: true, transcribe: true };
    answer = true;
    asked.length = 0;
    window.confirm = (msg?: string) => (asked.push(String(msg)), answer);
  });
  afterEach(() => {
    (window as { confirm?: unknown }).confirm = undefined;
  });

  it("the owner's ⋯ menu offers the four Redo items; one asks for its clips, then runs on the whole library", async () => {
    const host = await mount();
    await openMore(host);
    for (const label of all) expect(moreItem(label), label).toBeDefined();
    await act(async () => moreItem("Transcripts")!.click());
    await settle();
    expect(asked[0]).toContain("For 2 clips");
    expect(server.redone).toEqual([
      { kinds: ["transcribe"], ids: "all", count: true },
      { kinds: ["transcribe"], ids: "all", count: false },
    ]);
  });

  it("a press that is not confirmed sends only the count", async () => {
    answer = false;
    const host = await mount();
    await openMore(host);
    await act(async () => moreItem("Search data")!.click());
    await settle();
    expect(server.redone).toEqual([{ kinds: ["embed"], ids: "all", count: true }]);
  });

  it("the owner page has no All clips group", async () => {
    const host = await mount();
    await openMore(host);
    await act(async () => moreItem("Library settings")!.click());
    await settle();
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("All clips");
  });

  it("Effort Off offers no Redo at all", async () => {
    server.settings = { describe: false, look: false, transcribe: false, embed: false };
    const host = await mount();
    await openMore(host);
    for (const label of all) expect(moreItem(label), label).toBeUndefined();
  });

  it("the selection bar's Redo runs the picked clips only, for each kind it offers", async () => {
    const host = await mount();
    await click(host.querySelector("main")!.querySelectorAll<HTMLElement>("[data-keep-picked]")[0], { metaKey: true });
    await act(async () => pointerOpen(bar().querySelector('button[title="Redo"]')!));
    for (const label of all) expect(moreItem(label), label).toBeDefined();
    await act(async () => moreItem("Search data")!.click());
    await settle();
    expect(server.redone).toEqual([{ kinds: ["embed"], ids: ["one"], count: false }]);
  });

  it("plays clips from the server on a Mac server even when proxy uploads are off", async () => {
    const { useAuth } = await import("@/lib/auth");
    const prev = useAuth.getState().kind;
    server.settings = { upload: "none" };
    server.items = [{ ...clip("mac1"), versionId: "ver_mac1" }];
    try {
      useAuth.setState({ kind: "mac" });
      const host = await mount();
      await click(host.querySelector("main")!.querySelector<HTMLElement>("[data-keep-picked]")!);
      await settle();
      await settle();
      expect(document.querySelector("video")?.getAttribute("src")).toContain("/api/library/media/ver_mac1/play");
    } finally {
      act(() => void useAuth.setState({ kind: prev })); // the page is still up and follows the server's kind
    }
  });

  it("does not request /play on a non-Mac server when Upload is none", async () => {
    const { useAuth } = await import("@/lib/auth");
    const prev = useAuth.getState().kind;
    server.settings = { upload: "none" };
    server.items = [{ ...clip("sh1"), versionId: "ver_sh1" }];
    try {
      useAuth.setState({ kind: "server" });
      const host = await mount();
      await click(host.querySelector("main")!.querySelector<HTMLElement>("[data-keep-picked]")!);
      await settle();
      await settle();
      expect(document.querySelector("video")?.getAttribute("src")).toBeNull();
    } finally {
      act(() => void useAuth.setState({ kind: prev })); // the page is still up and follows the server's kind
    }
  });

  it("hides Location in the sidebar on This Mac, offers Server + exclusive Only toggles on remote servers, and preserves saved smart folder location", async () => {
    const { useAuth } = await import("@/lib/auth");
    const { withSaved } = await import("./library/Filters");
    expect(withSaved({}, { location: "server-only" })).toMatchObject({ location: "server-only" });
    expect(withSaved({ location: "here" }, { location: "server-only" })).toMatchObject({ location: "here" });

    const prevKind = useAuth.getState().kind;
    const prevDev = document.documentElement.dataset.macDevice;
    try {
      // On This Mac (no separate server): Location section is hidden even when macDevice is set
      document.documentElement.dataset.macDevice = "dev_local";
      useAuth.setState({ kind: "mac" });
      await mount();
      expect(document.querySelector('section[aria-label="Location"]')).toBeNull();

      // On remote server with Mac device: All / This computer / Server + exclusive Only toggles appear
      act(() => root?.unmount());
      useAuth.setState({ kind: "server" });
      await mount();
      const loc = () => document.querySelector('section[aria-label="Location"]');
      expect(loc()).not.toBeNull();
      const pill = (name: string) => [...loc()!.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
      expect(pill("This computer")).toBeDefined();
      expect(pill("Server")).toBeDefined();
      await act(async () => pill("This computer")!.click());
      expect(pill("Only on this computer")).toBeDefined();
      await act(async () => pill("Only on this computer")!.click());
      expect(pill("Only on this computer")!.getAttribute("aria-pressed")).toBe("true");
      await act(async () => pill("This computer")!.click());
      expect(pill("Only on this computer")!.getAttribute("aria-pressed")).toBe("false");
      await act(async () => pill("Server")!.click());
      expect(pill("Only on server")).toBeDefined();
      await act(async () => pill("Only on server")!.click());
      expect(pill("Only on server")!.getAttribute("aria-pressed")).toBe("true");
      await act(async () => pill("Server")!.click());
      expect(pill("Only on server")!.getAttribute("aria-pressed")).toBe("false");
    } finally {
      act(() => void useAuth.setState({ kind: prevKind }));
      if (prevDev === undefined) delete document.documentElement.dataset.macDevice;
      else document.documentElement.dataset.macDevice = prevDev;
    }
  });

  it("offers Reprocess in the right-click menu and selection bar only for broken clips, and sends only broken IDs", async () => {
    server.items = [
      clip("good"),
      { ...clip("bad"), state: "failed" },
      { ...clip("ups"), state: "ready", failed: { step: "send", error: "The server refused the original (500)" } },
    ];
    const host = await mount();
    const cards = () => [...host.querySelector("main")!.querySelectorAll<HTMLElement>("[data-keep-picked]")];
    const openMenu = async (i: number) => {
      await act(async () => void cards()[i]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
      return [...document.querySelectorAll('[role="menuitem"]')].find((x) => x.textContent?.trim() === "Reprocess") as HTMLElement | undefined;
    };

    // Healthy clip: no Reprocess in right-click menu
    expect(await openMenu(0)).toBeUndefined();
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    // Broken clip ("Could not read the file"): Reprocess appears and triggers retryClips
    const item = await openMenu(1);
    expect(item).toBeDefined();
    await act(async () => item!.click());
    await settle();
    expect(server.retriedClips).toEqual([["bad"]]);

    // Selecting only the healthy clip: no Reprocess on the selection bar
    await act(async () => void cards()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    const bar = () => document.querySelector('[role="toolbar"][aria-label="Selected clips"]')!;
    expect(bar().querySelector('button[title="Reprocess"]')).toBeNull();

    // Adding the failed-upload clip to the selection: Reprocess appears and sends only the broken ID
    await act(async () => void cards()[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    const btn = bar().querySelector('button[title="Reprocess"]') as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    await act(async () => btn!.click());
    await settle();
    expect(server.retriedClips).toEqual([["bad"], ["ups"]]);
  });

  it("does not request /play for a Finals clip on a non-Mac server when finalsUpload is none", async () => {
    const { useAuth } = await import("@/lib/auth");
    const prev = useAuth.getState().kind;
    server.settings = { upload: "none", finalsUpload: "none" };
    server.items = [{ ...clip("fin1"), versionId: "ver_fin1", finished: true }];
    try {
      useAuth.setState({ kind: "server" });
      const host = await mount();
      await click(host.querySelector("main")!.querySelector<HTMLElement>("[data-keep-picked]")!);
      await settle();
      await settle();
      expect(document.querySelector("video")?.getAttribute("src")).toBeNull();
    } finally {
      act(() => void useAuth.setState({ kind: prev }));
    }
  });
});

describe("Scan recovery", () => {
  it("asks the computer that actually holds the folder to scan it, with a visible wait", async () => {
    useAuth.setState({ kind: "cloud" });
    server.items = [];
    const reader = { host: "mac_other", computer: "Tiny Mac", name: "Footage", folder: "f2" };
    server.watch = { allowed: false, folders: [], missing: 0, scans: [reader] };
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/lib_tiny/watch/request")) {
        requests.push(String(init?.body));
        server.watch = { allowed: false, folders: [], missing: 0, scans: [{ ...reader, requested: 1, started: 0 }] };
        return Response.json({ ok: true });
      }
      if (String(url).includes("devices/storage")) return Response.json({ folders: [] });
      return new Response("{}", { status: 404 });
    });
    const host = await mount();
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Request scan")!.click());
    await settle();
    expect(requests).toEqual([JSON.stringify({ folder: "f2" })]);
    expect(host.textContent).toContain("Scan requested");
    expect(server.scans).toBe(0);
  });

  it("keeps recovery available for a configured remote source still awaiting the first clip", async () => {
    useAuth.setState({ kind: "cloud" });
    server.items = [];
    server.watch = { allowed: false, folders: [], missing: 0 };
    document.documentElement.dataset.macDevice = "mac_test";
    const responses: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      responses.push(String(url));
      if (String(url).includes("devices/storage"))
        return Response.json({
          folders: [{ id: "f1", role: "footage", folderState: "ok", origin: { host: "mac_test", path: "/Volumes/Tiny/Source" } }],
        });
      return new Response("{}", { status: 404 });
    });
    const host = await mount();
    expect(responses.some((x) => x.includes("devices/storage"))).toBe(true);
    expect(host.textContent).toContain("Waiting for");
    expect(more(host)).not.toBeNull();
    delete document.documentElement.dataset.macDevice;
  });
});
