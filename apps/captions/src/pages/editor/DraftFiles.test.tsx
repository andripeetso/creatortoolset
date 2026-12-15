// @vitest-environment happy-dom
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { LibrarySummary } from "@contracts/library";
import * as queue from "@/lib/import-queue";
import * as library from "@/lib/library";
import { LocalClipRegistry, type LocalEntry } from "@/lib/nle/local-media";
import { useDraftFiles } from "./DraftFiles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("reads the picker once and tracks each draft entry by the key returned for its file", async () => {
  const files = Array.from({ length: 148 }, (_, i) => new File(["x"], `clip-${i}.${i % 2 ? "mov" : "jpg"}`));
  const postMessage = vi.fn(async (ask: string) => ask === "picked"
    ? { files: files.map(({ name, size }) => ({ name, size, path: "/media/" + name })) }
    : {});
  vi.stubGlobal("webkit", { messageHandlers: { thisMac: { postMessage } } });
  vi.spyOn(library, "listLibraries").mockResolvedValue([{ id: "lib", settings: { upload: "none" } } as LibrarySummary]);
  vi.spyOn(library, "getWatch").mockRejectedValue(new Error("No watch folders"));
  const entries: LocalEntry[] = [];
  vi.spyOn(LocalClipRegistry.prototype, "register").mockImplementation(async (file, localPath) => {
    const entry = { key: file.name, fileName: file.name, file, localPath } as LocalEntry;
    entries.push(entry);
    return entry;
  });
  const add = vi.spyOn(queue, "addImports").mockImplementation((batch) => batch.map((_, i) => 500 + i));
  let draft!: ReturnType<typeof useDraftFiles>;
  function Host({ id = "edit" }: { id?: string }) {
    const files = useDraftFiles({ id, workspace: "tiny", name: "Draft", control: { current: null }, enabled: true, editable: true });
    useLayoutEffect(() => { draft = files; });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Host />));
    await act(async () => draft.onFiles(files));
    expect(postMessage).toHaveBeenCalledExactlyOnceWith("picked");
    expect(entries).toHaveLength(files.length);
    expect(entries.at(-1)?.localPath).toBe("/media/clip-147.mov");
    document.documentElement.dataset.macDevice = "mac_1";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      folders: [{ role: "footage", origin: { host: "mac_1", path: "/media" } }],
    })));
    const prepared = await draft.prepareIngest(entries);
    expect(fetch).toHaveBeenCalledWith("/api/devices/storage", { headers: { "X-CT-Workspace": "tiny" } });
    expect(prepared.outside.copyFolder).toBe("/media");
    await act(async () => {
      const keys = await draft.queueIngest(entries, prepared, { ...prepared.start, copy: false });
      expect(keys?.get(files[0]!.name)).toBe(500);
      expect(keys?.get(files[147]!.name)).toBe(647);
    });
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.calls[0]![1].workspace).toBe("tiny");
    expect(postMessage.mock.calls.filter(([ask]) => ask === "picked")).toHaveLength(1);

    // A delayed reply must not add a previous draft's files after switching away and back.
    let release!: () => void;
    postMessage.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ files: [] }); }));
    await act(async () => draft.onFiles(files));
    await act(async () => root.render(<Host id="other" />));
    await act(async () => root.render(<Host />));
    await act(async () => release());
    expect(entries).toHaveLength(files.length);
  } finally {
    delete document.documentElement.dataset.macDevice;
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
