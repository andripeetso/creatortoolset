import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadReviewFile } from "./review";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const stubStorage = () => {
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
};

describe("uploadReviewFile AbortSignal threading", () => {
  it("rejects immediately without issuing any network requests when already aborted", async () => {
    stubStorage();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const ctl = new AbortController();
    ctl.abort(new DOMException("Stopped", "AbortError"));

    const file = new File([new Uint8Array(8)], "demo.mp4", { type: "video/mp4" });
    await expect(uploadReviewFile(file, () => {}, { projectId: "ws-1", signal: ctl.signal })).rejects.toThrow("Stopped");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("threads signal to relay fetch, direct init fetch, and in-flight direct PUT XHR", async () => {
    stubStorage();
    const ctl = new AbortController();
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    let xhrAborts = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seenSignals.push(init?.signal);
        if (url === "/api/uploads/relay" && !init?.method) {
          return new Response(JSON.stringify({ active: "direct" }), { status: 200 });
        }
        if (url === "/api/uploads/relay" && init?.method === "POST") {
          return new Response(
            JSON.stringify({ id: "u1", partSize: 16, urls: ["https://bucket.example/part-1"] }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    class FakeXhr {
      status = 0;
      response = {};
      upload: { onprogress?: unknown } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      open() {}
      setRequestHeader() {}
      getResponseHeader() {
        return '"etag-1"';
      }
      send() {
        queueMicrotask(() => ctl.abort(new DOMException("User cancelled", "AbortError")));
      }
      abort() {
        xhrAborts++;
        this.onabort?.();
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);

    const file = new File([new Uint8Array(16)], "screen.mp4", { type: "video/mp4" });
    await expect(uploadReviewFile(file, () => {}, { projectId: "ws-1", signal: ctl.signal })).rejects.toThrow("User cancelled");
    expect(seenSignals).toEqual([ctl.signal, ctl.signal]);
    expect(xhrAborts).toBe(1);
  });

  it("threads signal through chunked upload fallback and cancels in-flight part XHR", async () => {
    stubStorage();
    const ctl = new AbortController();
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    let xhrAborts = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seenSignals.push(init?.signal);
        if (url === "/api/uploads/relay") {
          return new Response(JSON.stringify({ active: "chunked" }), { status: 200 });
        }
        if (url === "/api/review/upload") {
          return new Response(JSON.stringify({ id: "c1", partSize: 16 }), { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    class FakeXhr {
      status = 0;
      response = {};
      upload: { onprogress?: unknown } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      open() {}
      setRequestHeader() {}
      send() {
        queueMicrotask(() => ctl.abort(new DOMException("Cancelled chunk", "AbortError")));
      }
      abort() {
        xhrAborts++;
        this.onabort?.();
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);

    const file = new File([new Uint8Array(16)], "screen.mp4", { type: "video/mp4" });
    await expect(uploadReviewFile(file, () => {}, { projectId: "ws-1" }, undefined, ctl.signal)).rejects.toThrow("Cancelled chunk");
    expect(seenSignals).toEqual([ctl.signal, ctl.signal]);
    expect(xhrAborts).toBe(1);
  });
});
