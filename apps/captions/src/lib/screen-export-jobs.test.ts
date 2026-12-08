import { beforeEach, describe, expect, it } from "vitest";
import { clearScreenExportError, startScreenExport, stopScreenExport, useScreenExport } from "./screen-export-jobs";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("screen-export-jobs", () => {
  beforeEach(() => {
    stopScreenExport();
    clearScreenExportError();
  });

  it("tracks progress, skips unchanged frames, blocks a second export, and clears when finished", async () => {
    let finish!: () => void;
    let report!: (step: string, pct: number) => void;
    let updates = 0;
    const unsub = useScreenExport.subscribe(() => { updates++; });
    try {
      const started = startScreenExport({ href: "/record/r1", title: "Demo", workspace: "ws-1" }, (progress) => {
        report = progress;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      });
      expect(started).toBe(true);
      expect(useScreenExport.getState().job).toEqual({ href: "/record/r1", title: "Demo", workspace: "ws-1", step: "Exporting", pct: 0 });

      // second export rejected while one is running
      expect(startScreenExport({ href: "/record/r2", title: "Other" }, async () => {})).toBe(false);

      const before = updates;
      report("Exporting", 0.2);
      report("Exporting", 0.4);
      expect(updates).toBe(before);

      report("Exporting camera", 42.6);
      expect(useScreenExport.getState().job).toMatchObject({ step: "Exporting camera", pct: 43, workspace: "ws-1" });
      expect(updates).toBe(before + 1);

      report("Writing", 150);
      expect(useScreenExport.getState().job).toMatchObject({ step: "Writing", pct: 100, workspace: "ws-1" });

      finish();
      await flush();
      expect(useScreenExport.getState().job).toBeNull();
      expect(useScreenExport.getState().error).toBeNull();
    } finally {
      unsub();
    }
  });

  it("aborts via stopScreenExport without setting an error", async () => {
    let aborted = false;
    startScreenExport({ href: "/record/r1", title: "Demo" }, (_progress, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
    );
    stopScreenExport();
    await flush();
    expect(aborted).toBe(true);
    expect(useScreenExport.getState().job).toBeNull();
    expect(useScreenExport.getState().error).toBeNull();
  });

  it("records a failure error for the recording and clears it on request", async () => {
    startScreenExport({ href: "/record/r1", title: "Demo" }, async () => {
      throw new Error("Encoder failed");
    });
    await flush();
    expect(useScreenExport.getState().job).toBeNull();
    expect(useScreenExport.getState().error).toEqual({ href: "/record/r1", message: "Encoder failed" });

    clearScreenExportError("/record/other");
    expect(useScreenExport.getState().error).not.toBeNull();
    clearScreenExportError("/record/r1");
    expect(useScreenExport.getState().error).toBeNull();
  });
});
