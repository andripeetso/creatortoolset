import { afterEach, expect, it, vi } from "vitest";
import { chunkedUpload } from "./uploads";

// Stop on a chat reply that waits for its videos aborts their uploads: no part is sent after the abort.
afterEach(() => vi.unstubAllGlobals());

it("sends no further part once its signal is aborted, and rejects", async () => {
  const sent: string[] = [];
  const ctl = new AbortController();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "f1", partSize: 1 }), { status: 200 }));
  class FakeXhr {
    status = 200;
    response = {};
    upload: { onprogress?: unknown } = {};
    onload?: () => void;
    private url = "";
    open(_m: string, url: string) {
      this.url = url;
    }
    setRequestHeader() {}
    send() {
      sent.push(this.url);
      ctl.abort(); // Stop pressed while the first parts are on their way
      this.onload?.();
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  const file = new Blob([new Uint8Array(40)]);
  await expect(chunkedUpload("/api/assistant/files", "/api/assistant/files", file, { name: "a.mp4" }, () => {}, undefined, ctl.signal)).rejects.toThrow();
  // the six parallel senders each had one part on its way at most; the other 34 parts never went
  expect(sent.length).toBeLessThanOrEqual(6);
});

it("aborts an in-flight XHR immediately when its signal aborts mid-part", async () => {
  const ctl = new AbortController();
  let abortCalls = 0;
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "f-mid", partSize: 10 }), { status: 200 }));
  class AbortableXhr {
    status = 0;
    response = {};
    upload: { onprogress?: unknown } = {};
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    open() {}
    setRequestHeader() {}
    send() {
      // Simulate abort arriving while this XHR is still in flight
      queueMicrotask(() => ctl.abort(new DOMException("Cancelled", "AbortError")));
    }
    abort() {
      abortCalls++;
      this.onabort?.();
    }
  }
  vi.stubGlobal("XMLHttpRequest", AbortableXhr);
  const file = new Blob([new Uint8Array(10)]);
  await expect(
    chunkedUpload("/api/assistant/files", "/api/assistant/files", file, { name: "a.mp4" }, () => {}, undefined, ctl.signal),
  ).rejects.toThrow("Cancelled");
  expect(abortCalls).toBe(1);
});

it("macRangeSource splits slices larger than 8 MiB into <= 8 MiB Range fetches, preserves Content-Type, and respects concurrency", async () => {
  const { MAC_RANGE_CHUNK, macRangeSource } = await import("./uploads");
  const ranges: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const total = MAC_RANGE_CHUNK * 2 + 4; // 16 MiB + 4 bytes
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("ctlocal://media/")) {
      const range = String((init?.headers as Record<string, string>)?.Range ?? "");
      ranges.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const len = Number(m[2]) - Number(m[1]) + 1;
      expect(len).toBeLessThanOrEqual(MAC_RANGE_CHUNK);
      return new Response(new Uint8Array(len), {
        status: 206,
        headers: { "Content-Range": `bytes ${m[1]}-${m[2]}/${total}`, "Content-Type": "audio/flac" },
      });
    }
    if (String(url).endsWith("/complete")) return new Response(JSON.stringify({ id: "f2" }), { status: 200 });
    const body = JSON.parse(String(init?.body ?? "{}"));
    expect(body).toEqual({ name: "song.flac", mime: "audio/flac", size: total });
    return new Response(JSON.stringify({ id: "f2", partSize: MAC_RANGE_CHUNK * 2 }), { status: 200 });
  });
  class FakeXhr {
    status = 200;
    response = {};
    upload: { onprogress?: unknown } = {};
    onload?: () => void;
    open() {}
    setRequestHeader() {}
    send(body: Blob) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      expect(body.type).toBe("audio/flac");
      setTimeout(() => {
        inFlight--;
        this.onload?.();
      }, 5);
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  const src = macRangeSource("ctlocal://media/abc?ws=ws1", { size: total, name: "song.flac", type: "audio/flac" });
  const done = await chunkedUpload<{ id: string }>("/api/assistant/files", "/api/assistant/files", src, { name: src.name, mime: src.type }, () => {}, undefined, undefined, 2);
  expect(done.id).toBe("f2");
  expect(maxInFlight).toBeLessThanOrEqual(2);
  // part 1 (16 MiB) split into two 8 MiB Range fetches; part 2 is 4 bytes (parts 1 & 2 run concurrently)
  expect(ranges).toHaveLength(3);
  expect(new Set(ranges)).toEqual(new Set([
    `bytes=0-${MAC_RANGE_CHUNK - 1}`,
    `bytes=${MAC_RANGE_CHUNK}-${MAC_RANGE_CHUNK * 2 - 1}`,
    `bytes=${MAC_RANGE_CHUNK * 2}-${total - 1}`,
  ]));
});

it("macReadError maps 409 disk_away, 403, 404, and 416 to actionable messages", async () => {
  const { macReadError } = await import("./uploads");
  expect(await macReadError(new Response(JSON.stringify({ state: "disk_away", disk: "Samsung T7" }), { status: 409 }))).toContain("Samsung T7");
  expect(await macReadError(new Response(null, { status: 403 }))).toContain("Settings → Folders");
  expect(await macReadError(new Response(null, { status: 404 }))).toContain("not found");
  expect(await macReadError(new Response(null, { status: 416 }))).toContain("empty");
});
