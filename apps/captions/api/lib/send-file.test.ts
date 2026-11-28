import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { sendFile, servedType } from "./send-file";

const dir = mkdtempSync(path.join(tmpdir(), "send-file-"));

it("sends footage, sound and raster pictures as themselves, anything else as a download", () => {
  expect(servedType("video/webm;codecs=vp9,opus")).toBe("video/webm");
  expect(servedType("video/quicktime")).toBe("video/quicktime");
  expect(servedType("audio/mpeg")).toBe("audio/mpeg");
  expect(servedType("image/jpeg")).toBe("image/jpeg");
  for (const bad of ["text/html", "image/svg+xml", "application/xhtml+xml", "video/mp4x<script>", "", "text/html; video/mp4"]) {
    expect(servedType(bad)).toBe("application/octet-stream");
  }
});

it("a stored file is never sniffed or run as a page, and an empty one is an empty answer", async () => {
  const page = path.join(dir, "page");
  writeFileSync(page, "<script>alert(1)</script>");
  const empty = path.join(dir, "empty");
  writeFileSync(empty, "");
  const app = new Hono();
  app.get("/page", (c) => sendFile(c, page, "text/html"));
  app.get("/empty", (c) => sendFile(c, empty, "video/mp4"));
  const res = await app.request("/page");
  expect(res.headers.get("content-type")).toBe("application/octet-stream");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("content-security-policy")).toBe("sandbox");
  const none = await app.request("/empty");
  expect(none.status).toBe(200);
  expect(await none.text()).toBe("");
});

it("a browser whose copy is current gets no body, and a kept picture says so", async () => {
  const pic = path.join(dir, "pic.jpg");
  writeFileSync(pic, "jpeg");
  const app = new Hono();
  app.get("/pic", (c) => sendFile(c, pic, "image/jpeg", undefined, "private, max-age=31536000, immutable"));
  const first = await app.request("/pic");
  expect(first.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  const again = await app.request("/pic", { headers: { "if-modified-since": first.headers.get("last-modified")! } });
  expect(again.status).toBe(304);
  const older = await app.request("/pic", { headers: { "if-modified-since": new Date(0).toUTCString() } });
  expect(older.status).toBe(200);
  expect(await older.text()).toBe("jpeg");
  expect(first.headers.get("etag")).toMatch(/^"4-\d+"$/);
});

it("handles RFC 9110 suffix ranges (bytes=-500) and 0-byte files safely", async () => {
  const payload = "A".repeat(700) + "B".repeat(500);
  const big = path.join(dir, "big.mp4");
  writeFileSync(big, payload);
  const empty = path.join(dir, "empty2.mp4");
  writeFileSync(empty, "");
  const app = new Hono();
  app.get("/big", (c) => sendFile(c, big, "video/mp4"));
  app.get("/empty", (c) => sendFile(c, empty, "video/mp4"));

  const suffix = await app.request("/big", { headers: { Range: "bytes=-500" } });
  expect(suffix.status).toBe(206);
  expect(suffix.headers.get("content-range")).toBe("bytes 700-1199/1200");
  expect(suffix.headers.get("content-length")).toBe("500");
  expect(await suffix.text()).toBe("B".repeat(500));

  const oversizedSuffix = await app.request("/big", { headers: { Range: "bytes=-5000" } });
  expect(oversizedSuffix.status).toBe(206);
  expect(oversizedSuffix.headers.get("content-range")).toBe("bytes 0-1199/1200");

  const emptyRange = await app.request("/empty", { headers: { Range: "bytes=-500" } });
  expect(emptyRange.status).toBe(416);
  expect(emptyRange.headers.get("content-range")).toBe("bytes */0");

  const emptyFull = await app.request("/empty");
  expect(emptyFull.status).toBe(200);
  expect(emptyFull.headers.get("content-length")).toBe("0");
  expect(await emptyFull.text()).toBe("");
});
