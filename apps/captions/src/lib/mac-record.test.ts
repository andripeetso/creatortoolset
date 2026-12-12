// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as dialogs from "./dialogs";
import { askSavePlace, canSaveExportChunked, savedOnMac, saveExportOnMac, throwAwayRecordings } from "./mac-record";

const said: string[] = [];
// "2"/"3": an app with save-place and exportSave, which keeps macSaveAs at "1" for older pages
const app = (version: "" | "1" | "2" | "3" | boolean) => {
  const v = typeof version === "boolean" ? (version ? "1" : "") : version;
  document.documentElement.dataset.macSaveAs = v && "1";
  if (v === "2" || v === "3") document.documentElement.dataset.macExportSave = "1";
  (window as unknown as { webkit: unknown }).webkit = { messageHandlers: { window: { postMessage: (m: string) => said.push(m) } } };
};
const fire = (type: string, detail: unknown) => window.dispatchEvent(new CustomEvent(type, { detail }));

afterEach(() => {
  said.length = 0;
  delete document.documentElement.dataset.macSaveAs;
  delete document.documentElement.dataset.macExportSave;
  delete document.documentElement.dataset.macRecordTrash;
  vi.restoreAllMocks();
});

describe("Export asks where the video goes before it is made", () => {
  it("an app from before the ask: goes on at once, nothing asked (it saves to Downloads)", async () => {
    app(false);
    expect(await askSavePlace("Take (zoomed).mp4")).toBe(true);
    expect(said).toEqual([]);
  });

  it("asks the v1 app with save-as / save-for, and goes on only when a place was chosen", async () => {
    app("1");
    expect(canSaveExportChunked()).toBe(false);
    const chosen = askSavePlace("Take (zoomed).mp4");
    expect(said).toEqual(["record-save-as:Take (zoomed).mp4"]);
    fire("mac-save-as", { ok: true });
    expect(await chosen).toBe(true);

    const cancelled = askSavePlace("Take (zoomed).mp4", false);
    expect(said[1]).toBe("record-save-for:Take (zoomed).mp4");   // Send to Editor: not shown in Finder
    fire("mac-save-as", { ok: false });
    expect(await cancelled).toBe(false);
  });

  it("asks the v2 app with save-place JSON including panel message and companion camera name", async () => {
    app("2");
    const chosen = askSavePlace("Take (zoomed).mp4", {
      reveal: false,
      cameraName: "Take (camera).mp4",
      message: "Saves both files here.",
    });
    expect(said).toHaveLength(1);
    expect(said[0]!.startsWith("record-save-place:")).toBe(true);
    expect(JSON.parse(said[0]!.slice("record-save-place:".length))).toEqual({
      name: "Take (zoomed).mp4",
      reveal: false,
      cameraName: "Take (camera).mp4",
      message: "Saves both files here.",
    });
    fire("mac-save-as", { ok: true });
    expect(await chosen).toBe(true);

    // Send to Media Library names the folder; one the app can't write into is its reason, not a Cancel
    const refused = askSavePlace("Take (zoomed).mp4", { reveal: false, dir: "/Volumes/MEDIA/Footage/Imports/Take" });
    expect(JSON.parse(said[1]!.slice("record-save-place:".length)).dir).toBe("/Volumes/MEDIA/Footage/Imports/Take");
    fire("mac-save-as", { ok: false, error: "MEDIA isn't connected." });
    await expect(refused).rejects.toThrow("MEDIA isn't connected.");
  });

  it("hears where its own export was written, a failed one as an error, and stops on Stop", async () => {
    const ctl = new AbortController();
    const saved = savedOnMac("Take (zoomed).mp4", ctl.signal);
    fire("mac-saved", { name: "Other.mp4", path: "/Users/me/Other.mp4" });   // someone else's
    fire("mac-saved", { name: "Take (zoomed).mp4", path: "/Users/me/Take.mp4" });
    expect(await saved).toBe("/Users/me/Take.mp4");

    const failed = savedOnMac("Take (zoomed).mp4", ctl.signal);
    fire("mac-saved", { name: "Take (zoomed).mp4", path: null });
    await expect(failed).rejects.toThrow("could not be saved");

    const stopped = savedOnMac("Take (zoomed).mp4", ctl.signal);
    ctl.abort();
    await expect(stopped).rejects.toBeDefined();
  });

  it("streams chunks over exportSave on v3+, reports progress, and aborts cleanly on failure or cancel", async () => {
    app("3");
    expect(canSaveExportChunked()).toBe(true);
    const ops: Record<string, unknown>[] = [];
    const chunks: Uint8Array[] = [];
    (window as unknown as { webkit: { messageHandlers: Record<string, unknown> } }).webkit.messageHandlers.exportSave = {
      postMessage: async (body: Record<string, unknown>) => {
        ops.push(body);
        if (body.op === "open") return { id: "w_1" };
        if (body.op === "write") {
          const bin = atob(String(body.data));
          chunks.push(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
          return { ok: true };
        }
        if (body.op === "close") return { path: "/Users/me/Downloads/Take (zoomed).mp4" };
        return { ok: true };
      },
    };

    const pcts: number[] = [];
    const payload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const path = await saveExportOnMac(new Blob([payload]), "Take (zoomed).mp4", new AbortController().signal, (p) => pcts.push(p), 4);
    expect(path).toBe("/Users/me/Downloads/Take (zoomed).mp4");
    expect(pcts).toEqual([0, 40, 80, 100]);
    expect(ops.map((o) => o.op)).toEqual(["open", "write", "write", "write", "close"]);
    expect(new Uint8Array(chunks.flatMap((c) => [...c]))).toEqual(payload);

    // Mid-write error triggers abort
    const abortOps: string[] = [];
    (window as unknown as { webkit: { messageHandlers: Record<string, unknown> } }).webkit.messageHandlers.exportSave = {
      postMessage: async (body: Record<string, unknown>) => {
        abortOps.push(String(body.op));
        if (body.op === "open") return { id: "w_2" };
        if (body.op === "write") return { error: "Disk full" };
        return { ok: true };
      },
    };
    await expect(saveExportOnMac(new Blob([payload]), "Take (zoomed).mp4", new AbortController().signal, undefined, 4)).rejects.toThrow("Disk full");
    expect(abortOps).toEqual(["open", "write", "abort"]);
  });

  it.each(["stop", "close error"])("does not report a saved file after a %s on the last chunk", async (failure) => {
    app("3");
    const controller = new AbortController();
    const progress: number[] = [], ops: string[] = [];
    (window as unknown as { webkit: { messageHandlers: Record<string, unknown> } }).webkit.messageHandlers.exportSave = {
      postMessage: async ({ op }: { op: string }) => {
        ops.push(op);
        if (op === "open") return { id: "take" };
        if (op === "write" && failure === "stop" && progress.at(-1) === 99) controller.abort();
        if (op === "close") return { error: "Could not move the video" };
        return { ok: true };
      },
    };
    const save = saveExportOnMac(new Blob([new Uint8Array(1001)]), "Take.mp4", controller.signal, (p) => progress.push(p), 1000);
    await expect(save).rejects.toThrow();
    expect(progress).toEqual([0, 99]);
    expect(ops).toEqual(failure === "stop" ? ["open", "write", "write", "abort"] : ["open", "write", "write", "close", "abort"]);
  });
});

describe("Throw away", () => {
  it("asks once for several recordings, then sends each to the Trash; none goes when the answer is no", async () => {
    app("");
    document.documentElement.dataset.macRecordTrash = "1";
    const ask = vi.spyOn(dialogs, "confirmDialog").mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const two = [{ id: "a", name: "First" }, { id: "b", name: "Second" }];
    expect(await throwAwayRecordings(two)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toMatchObject({ title: "Throw 2 recordings away?" });
    expect(said).toEqual(["record-trash:a", "record-trash:b"]);
    expect(await throwAwayRecordings(two)).toBe(false);
    expect(said).toHaveLength(2);
  });

  it("says what goes with a recording the Media Library reads where it is", async () => {
    app("");
    document.documentElement.dataset.macRecordTrash = "1";
    const ask = vi.spyOn(dialogs, "confirmDialog").mockResolvedValue(false);
    await throwAwayRecordings([{ id: "a", name: "First" }]);
    expect(ask.mock.lastCall![0].body).toBe("It goes to the Trash.");
    await throwAwayRecordings([{ id: "a", name: "First", sent: true }]);
    expect(ask.mock.lastCall![0].body).toContain("its clip will be missing here");
    await throwAwayRecordings([{ id: "a", name: "First" }, { id: "b", name: "Second", sent: true }]);
    expect(ask.mock.lastCall![0].body).toContain("their clips will be missing here");
  });
});
